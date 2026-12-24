# Completed-turn intake (`turn-ingest`)

Owner: Throughline. First consumer: BellTeam `gemini-web` seats, which have no CLI hooks.
Decision: [ADR 0083](../adr/0083-turn-ingest.md).

## Public contract

`throughline turn-ingest --json` (main) or `throughline turn-ingest --fork --json` (read-only
fork) reads one JSON object on stdin:

```ts
{
  schema: 'throughline.turn_ingest.v1',
  source: 'gemini-web',        // the only source in v1
  projectPath: string,         // absolute; the same value the reader passes to handoff-context --project
  threadId: string,            // stable chat id, 1-256 chars, no control characters
  turns: [{                    // completed turns only, at least one, turnNumber strictly increasing
    turnNumber: number,        // positive integer, stable per thread across restarts
    user: string,              // the original prompt, without any injected memory block (no echo)
    assistant: string,         // the final reply
    completedAt: string        // ISO 8601 with a time zone
  }],
  sessionKind?: 'fork',        // required with --fork, forbidden without it
  parentSessionId?: string,    // required with --fork, forbidden without it
  forkId?: string              // optional with --fork, forbidden without it
}
```

Success (exit 0, stdout):
`{"schema":"throughline.turn_ingest.v1","status":"ready","sessionId":"gemini-web:<threadId>","ackedTurnNumber":<highest turnNumber of this batch>}`

Failure (exit 1, stderr): `{"schema":"throughline.turn_ingest.v1","status":"error","code":"E_..."}`.
The codes are fixed and never carry conversation text or paths.

Reading needs nothing new: `handoff-context --project <path> --json --disclosure silent --sessions recent`
returns these turns together with the CLI turns of the same project, newest session first.

## Function diagram

| Caller | Function / source | Result |
| --- | --- | --- |
| Consumer after a completed turn (or a backfill) | `bin/throughline.mjs` -> `cli/turn-ingest.run` | Parse argv and stdin; map errors to fixed codes |
| CLI | `turn-ingest.ingestTurns` | Validate the whole request, then one transaction on the shared DB |
| Automatic readers | existing `cli/handoff-context` | Main sessions of the project, ordered by `sessions.updated_at` |
| Claude `/clear` predecessor search | existing `session-start.findLatestClaudePredecessor` | `gemini-web:` is a non-Claude prefix in `hosts/identity`, so it is never merged into a Claude session |

## Data flow

```mermaid
flowchart LR
  Seat[gemini-web seat] -->|turn_ingest.v1 on stdin| CLI[turn-ingest]
  CLI -->|sessions + bodies, one transaction| DB[(shared Throughline DB)]
  DB --> Context[handoff-context / recall / detail]
  Context --> Cli[CLI fallback seat]
  Context --> Seat
```

| Stored field | Value |
| --- | --- |
| `sessions.session_id` | `gemini-web:<threadId>`; a new or rolled-over chat is a new session |
| `sessions.project_path` | `projectPath` of the first batch; a later different project is refused |
| `sessions.updated_at` | highest `completedAt` seen, never the ingest time, so a backfill does not jump ahead of newer work |
| `bodies` | two rows per turn, `origin_session_id` = the session; `created_at` = `completedAt` (assistant) and 1 ms earlier (user), so the pair keeps its order |

## State

| Stored state of (session, turnNumber) | Incoming turn | Next state | Answer |
| --- | --- | --- | --- |
| absent | valid | stored | ready |
| stored, same user and assistant text | resend | unchanged (first `completedAt` kept) | ready |
| stored, different text | any | unchanged, whole batch rolled back | `E_TURN_CONFLICT` |
| session belongs to another project | any | unchanged | `E_TURN_PROJECT` |
| main session with rows | `--fork` | unchanged (main memory is never relabelled) | `E_TURN_CONFLICT` |
| fork session | main or `--fork` | stays fork (the label is never cleared) | ready |
| any | invalid request, or flag and fork fields disagree | DB not opened | `E_TURN_INPUT` |
| any | DB busy, unwritable or other failure | transaction rolled back | `E_TURN_STORE`; resend the same batch |

A process that dies before commit leaves nothing; a lost answer is recovered by resending, which is
a no-op. Nothing is retried or queued inside Throughline, and there is no in-memory state.

## Scope

L2 only. No tool I/O (L3), no L1 summary, no observer completion receipt, no baton, no hooks.
Fork sessions follow [fork session isolation](fork-session-isolation.md).
