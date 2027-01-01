# Seat clone session isolation

Owner: Throughline. Consumer: BellTeam `seat-clones` (Design v3, `SC5`).

A seat clone is a writable parallel session that BellTeam launches in
`<bot project>/work/.clones/<cloneId>/`. Throughline keeps its records under the
seat's project, labels them `clone`, and never lets them into the main seat's
automatic memory or Observer feed.

**Precondition:** launch clones only on hosts running Throughline 0.28.0 or later.
Older versions ignore the marker and store the clone as a main session.

## Launcher marker

`THROUGHLINE_SESSION_KIND=clone`, `THROUGHLINE_CLONE_ID` (non-empty) and
`THROUGHLINE_PROJECT_PATH` (absolute, the seat's project). An incomplete marker is
`E_CLONE_ENV_INVALID` before any row, baton or `.vscode/tasks.json` is written.
`runAntigravityHook` prints `E_ANTIGRAVITY_CAPTURE` for it; `hook-failures.log` keeps
the real code. A resume without the marker keeps the stored `clone` row.

## Store contract (schema v15)

`sessions.clone_id TEXT` (nullable). A clone row has `session_kind='clone'`,
`clone_id`, and `project_path` = the seat's project.

| Existing row | Event | Next row | Result |
| --- | --- | --- | --- |
| none, or main without bodies | valid marker | `clone(id)` | labelled before bodies |
| `clone(id)` | same id, or resume without marker | `clone(id)` | records appended |
| main with bodies | marker | unchanged | refused `main_records_exist` |
| fork | marker | unchanged | refused `kind_conflict` |
| `clone(id)` | another id | unchanged | refused `clone_id_conflict` |

A refusal throws before any body in Stop (`E_CLONE_SESSION_CONFLICT`,
`E_ANTIGRAVITY_CLONE`) and rolls back the Codex capture transaction.
SessionStart and UserPromptSubmit register and consume nothing.

## Function and data-flow diagram

```mermaid
flowchart TD
  Env[launcher marker] --> Check{cloneIdentityFromEnv before any write}
  Check -->|incomplete| Err[E_CLONE_ENV_INVALID]
  Check -->|valid or stored clone row| Mark{markCloneSession}
  Mark -->|refused| Refuse[Stop and Codex throw, start and prompt hooks do nothing]
  Mark -->|marked| Store[(sessions clone row, bodies, details)]
  Store -->|excluded| Main[main selectors, merge, pending handoff, plain detail]
  Store --> Ctx[auditor and caveat context: matchesSessionProject]
  Store --> Detail[detail --clone id]
  Remote[remote-ingest --clone] -->|own store per Bot| RemoteStore[(remote store: clone row, bodies, details)]
  RemoteStore --> RemoteDetail[detail --clone id --bot bot]
  Rollout[Codex rollout under work/.clones/id] -->|isCloneWorkspaceDescendant| Skip[excluded from observer check, read, wait]
```

| Entrypoint | Clone behaviour |
| --- | --- |
| `session-start`, `prompt-submit` | label only: no pending handoff, injection, baton or `tasks.json` |
| `turn-processor` | stores L2/L3/L1; no completed-turn receipt, state file, relocated-project update, auto handoff, Desktop open or `tasks.json` |
| `claude-auto-handoff` PreCompact | `skipped`/`clone_session` |
| `codex-hook`, `codex-capture` | no `forked_from_id` needed; no monitor state or `tasks.json` |
| Antigravity start / Stop | label under the seat's project; no `/tl` baton |
| `turn-ingest` | label before bodies, under the seat's project; refusal is `E_CLONE_SESSION_CONFLICT` and stores nothing |

Readers: `auditor-context` and `caveat-context` accept the seat's project or that
clone's own workspace. `throughline detail` excludes clones;
`throughline detail --clone <id> [time] [--project <path>]` reads one clone
(`--project` defaults to `THROUGHLINE_PROJECT_PATH` inside a clone, else the cwd;
bad arguments exit 1, no match exits 0). The project is compared as a path, so the
separators and, on Windows, the case may differ from the launcher's value.
A terminal member's clone is also stored on the server by
[`remote-ingest --clone`](remote-ingest.md#seat-clones) and read there with `--bot <botId>`.
`handoff-context --session` and `recall` label the clone.

`turn-ingest` labels by the same launcher marker in the environment of its call (0.31.0), so the process that
calls it for a clone must pass the marker on.

Connections: [README](README.md), [fork session isolation](fork-session-isolation.md),
[observer-check](observer-check.md), [current-projections](current-projections.md).
