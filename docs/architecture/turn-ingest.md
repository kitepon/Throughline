# Completed-turn intake (`turn-ingest`)

Owner: Throughline. Consumers: BellTeam `gemini-web` seats, which have no CLI hooks, and the BellTeam hook plugin
of OpenCode seats, whose harness has no transcript file (`opencode`, 0.31.0).
Decisions: [ADR 0083](../adr/0083-turn-ingest.md), [ADR 0090](../adr/0090-opencode-and-remote-turns.md).

## Public contract

`throughline turn-ingest --json` reads one JSON object on stdin:

```ts
{
  schema: 'throughline.turn_ingest.v1',
  source: 'gemini-web' | 'opencode', // 'opencode' since 0.31.0; older versions answer E_TURN_INPUT
  projectPath: string,         // absolute; the same value the reader passes to handoff-context --project
  threadId: string,            // stable chat id, 1-256 chars, no control characters
  turns: [{                    // completed turns only, at least one, turnNumber strictly increasing
    turnNumber: number,        // positive integer, stable per thread across restarts
    user: string,              // the original prompt, without any injected memory block (no echo)
    assistant: string,         // the final reply
    completedAt: string        // ISO 8601 with a time zone
  }]
}
```

Acceptance test: ingest two turns, then `handoff-context --project <path> --json --sessions recent`
returns them, ordered by `updated_at` against a CLI session of the same project.

Success (exit 0, stdout):
`{"schema":"throughline.turn_ingest.v1","status":"ready","sessionId":"<source>:<threadId>","ackedTurnNumber":<highest turnNumber of this batch>}`

Failure (exit 1, stderr): `{"schema":"throughline.turn_ingest.v1","status":"error","code":"E_...","turnNumber":<n>}`
(`turnNumber` only with `E_TURN_CONFLICT`). The codes are fixed and never carry conversation text or paths.

| Code | Meaning | Caller's next step |
| --- | --- | --- |
| `E_TURN_INPUT` | Unknown argument or invalid request; the DB is not opened | Fix the request; resending the same bytes fails again |
| `E_TURN_CONFLICT` | `turnNumber` is already stored with different text; nothing of the batch is stored | Keep the stored memory: drop that turn and resend the rest, or, if the chat history was rewritten, continue under a new `threadId` |
| `E_TURN_PROJECT` | `threadId` belongs to another project | Use a new `threadId` for the new project |
| `E_CLONE_ENV_INVALID` | The launcher marker of a seat clone is incomplete; the DB is not opened | Fix the launcher; nothing is stored as main |
| `E_CLONE_SESSION_CONFLICT` | The session is already stored as main, as a fork or under another clone ID | None for that session; nothing of the batch is stored |
| `E_TURN_STORE` | DB busy, unwritable or another failure; rolled back | Resend the same batch later |

Turns are append-only per `threadId`. A web chat that rewrites a completed turn (edited prompt,
regenerated reply, a retry that produced a second answer) continues under a new `threadId`, for example
`<chatId>#2`, and sends only the turns from the change on.

The request has no fork or clone field. The label comes from the launcher marker in the environment of the
call, as for every hook host ([clone](clone-session-isolation.md), [fork](fork-session-isolation.md)):
a clone's turns go under the seat's project (`THROUGHLINE_PROJECT_PATH`) and `projectPath` of the request, the
clone's own workspace, is not compared; a resume without the marker keeps the stored label.
Any extra argument such as `--fork` is refused before stdin is stored.

The call is one transaction without a turn-count or size limit of its own; the caller keeps batches
small enough for its own timeout (one turn after each completion, small chunks for a backfill).

The calls after each completed turn, the resend after `E_TURN_STORE` and the restart-stable numbering
belong to the consumer and are drawn in its own diagram (BellTeam gemini-web execution), with this port
as the contracted line.

Reading needs nothing new: `handoff-context --project <path> --json --disclosure silent --sessions recent`
returns these turns together with the CLI turns of the same project, newest session first.

## Function diagram

| Caller | Function / source | Result |
| --- | --- | --- |
| Consumer after a completed turn (or a backfill) | `bin/throughline.mjs` -> `cli/turn-ingest.run` | Parse argv and stdin; map errors to fixed codes |
| CLI | `turn-ingest.ingestTurns` | Validate the whole request and the launcher marker, then one transaction on the shared DB: label, project check, bodies |
| `ingestTurns` after the commit | `l1-worker` -> `haiku-summarizer.summarizeToL1` | `agy` for `gemini-web`, `opencode run` for `opencode` ([ADR 0090](../adr/0090-opencode-and-remote-turns.md)) |
| `handoff-context --project` (latest / recent) | existing `cli/handoff-context` | Includes these turns (L2 only), ordered with CLI sessions by `updated_at` |
| `latest-session`, `handoff-preview` | newest main session of any host | May return a `gemini-web:` or `opencode:` session: intended, it is the project's newest work; L2 only |
| `codex-resume`, `codex-handoff-start`, `codex-summarize`, the Codex smokes | `session_id LIKE 'codex:%'` | Unaffected |
| `recall`, `detail`, `handoff-context --session` | explicit session or time | Return the L2 pair and any L1; there is no L3 to show |
| Claude auto handoff, observer feed | Claude host check; completion receipts | Never a source: the host is not Claude and no receipt is written |
| Claude `/clear` predecessor search | existing `session-start.findLatestClaudePredecessor` | `gemini-web:` and `opencode:` are non-Claude prefixes in `hosts/identity`, so they are never merged into a Claude session |

## Data flow

```mermaid
flowchart LR
  Seat[gemini-web seat, OpenCode plugin] -->|turn_ingest.v1 on stdin| CLI[turn-ingest]
  Env[launcher marker in the environment] --> CLI
  CLI -->|sessions + label + bodies, one transaction| DB[(shared Throughline DB)]
  DB -->|more than 20 turns| L1[l1-worker: agy or opencode run]
  L1 -->|summary, or raw L2 on failure| DB
  DB --> Context[handoff-context / recall / detail]
  Context --> Cli[CLI fallback seat]
  Context --> Seat
```

| Stored field | Value |
| --- | --- |
| `sessions.session_id` | `<source>:<threadId>`; a new or rolled-over chat is a new session |
| `sessions.project_path` | `projectPath` of the first batch; a later different project is refused. For a clone: the seat's project from the marker |
| `sessions.session_kind`, `clone_id`, `fork_id` | from the launcher marker, set before any body; otherwise main |
| `sessions.updated_at` | highest `completedAt` seen, so a backfill does not jump ahead of newer work; a time in the future is clamped to the ingest time |
| `bodies` | two rows per turn, `origin_session_id` = the session; `created_at` = `completedAt` (assistant) and 1 ms earlier (user), so the pair keeps its order |

## State

| Stored state of (session, turnNumber) | Incoming turn | Next state | Answer |
| --- | --- | --- | --- |
| absent | valid | stored | ready |
| stored, same user and assistant text | resend | unchanged (first `completedAt` kept) | ready |
| stored, different text | any | unchanged, whole batch rolled back | `E_TURN_CONFLICT` with `turnNumber` |
| session belongs to another project | any | unchanged | `E_TURN_PROJECT` |
| session that cannot take the clone label | any | unchanged | `E_CLONE_SESSION_CONFLICT` |
| any | incomplete clone marker | DB not opened | `E_CLONE_ENV_INVALID` |
| any | unknown argument or invalid request | DB not opened | `E_TURN_INPUT` |
| any | DB busy, unwritable or other failure | transaction rolled back | `E_TURN_STORE`; resend the same batch |

A process that dies before commit leaves nothing; a lost answer is recovered by resending, which is
a no-op. Nothing is retried or queued inside Throughline, and there is no in-memory state.

## Scope

No tool I/O (L3), no observer completion receipt, no baton, no hooks. Past the 20-turn window the
intake acknowledges first and starts a detached `l1-worker` ([ADR 0084](../adr/0084-harness-parity-l1-l3.md),
[ADR 0090](../adr/0090-opencode-and-remote-turns.md)).

| Worker state | Event | Next state |
| --- | --- | --- |
| no lock | intake with more than 20 turns | locked, one turn summarized (raw L2 on failure), lock removed |
| locked, owner alive | another intake | the new worker exits; the next intake starts one again |
| locked, owner dead or older than 120 s | intake | lock reclaimed |
| start failed | — | logged (`L1_WORKER_START_FAILED`); intake stays successful |
Without a launcher marker these sessions are main sessions ([fork session isolation](fork-session-isolation.md)).
