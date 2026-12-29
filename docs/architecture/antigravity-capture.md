# Antigravity CLI capture and handoff

Throughline owns capture, handoff and projection. Antigravity CLI owns the source log, the hook
events and skills. A standalone installation manages the `throughline` group in
`~/.gemini/config/hooks.json` and the `tl` skill. BellTeam Runtime is the sole writer of the shared
hook file on managed seats and installs the same group from Throughline's E1 descriptor by passing
`--antigravity`. Decisions and the state table are in
[ADR 0082](../adr/0082-antigravity-handoff-and-full-capture.md), amended by
[ADR 0086](../adr/0086-antigravity-joined-messages-and-whole-outputs.md).

## Functions

| Port | Responsibility |
| --- | --- |
| `install`, `uninstall`, `harness-entries --json --antigravity` | One group: `{"throughline": {"SessionStart": [command], "Stop": [command]}}`. `install` and `install --own-files` place `~/.gemini/config/skills/tl/SKILL.md`; a symlink or a file without the Throughline marker is left alone. |
| `antigravity-hook session-start` | For a new top-level conversation, consume the project baton, merge the predecessor and answer `injectSteps` with one system message. Subagents, forks, replayed events and projects without a baton answer `{}`. |
| `antigravity-hook stop` | Write the baton when the last input is `/tl`. On success, insert missing turns and grow stored ones as L2 (following `merged_into`), add the missing L3 rows of every turn, and run the lazy L1 step with `agy`. |
| `antigravity-capture --session <id> --json` | The same store step for a conversation already in the database. No new session, baton, L1 summary or `updated_at` change; identity comes from the stored row. `status` is `captured` (with `inserted` and `updated` turn counts), `not_recorded` or `source_missing`, exit 0. Invalid arguments, an unreadable log or a failed write exit 1 with `E_ANTIGRAVITY_CAPTURE_ARGS`, `E_ANTIGRAVITY_TRANSCRIPT` or `E_ANTIGRAVITY_CAPTURE`. |
| `handoff-context --project <path> --json --disclosure silent --sessions recent` | Read-only v1 context for launchers. BellTeam owns startup-file preparation and launch. |

## Data flow

```mermaid
flowchart LR
  Install[Standalone installer or managed E1 writer] --> Hooks[Native SessionStart and Stop group]
  Installer[install] --> Skill[tl skill]
  New[New conversation] -->|SessionStart| Start[session-start]
  Start -->|consume baton, merge| DB[(Throughline DB)]
  Start -->|systemMessage| New
  Conversation[Conversation] -->|/tl via skill| Conversation
  Conversation -->|Stop| Capture[stop]
  Transcript[Antigravity JSONL and steps/n/output.txt] --> Capture
  Transcript --> Recapture[antigravity-capture]
  Recapture -->|L2, L3| DB
  Capture -->|baton, L2, L3, L1| DB
  DB --> Context[handoff-context v1 / recall / detail]
```

## Capture boundary

Capture is synchronous on Stop. A missing transcript, invalid binding or database write failure leaves
existing memory intact and reports a fixed diagnostic without quoting conversation text. L3 holds
thinking, tool input and tool output of every turn (each tool call of a `PLANNER_RESPONSE` is paired with
the following `MODEL`/`GENERIC` rows of the same user input, in order), `SYSTEM_MESSAGE` rows except
Throughline's own handoff, and image `media`. An L3 or L1 failure keeps L2. The log stays read-only.

A turn is closed by the first user input group that has an answer: a completed `PLANNER_RESPONSE` text
without a tool call, or the group's last text once another input follows. Groups without one (a message
that joined a working turn) are part of the next closed turn, separated by the mid-turn input heading.
The turn keeps the number and times of the closing input. Open groups at the end of the log are not
stored.

| Stored turn | Log | Next |
| --- | --- | --- |
| absent | closed | inserted |
| present | new user and answer texts contain the stored ones | grown; `created_at` stays; Stop drops its L1 summary |
| present | otherwise | unchanged; `captured` answers `no` |
| tool output present | `steps/<n>/output.txt` adds text | replaced by the longer output that contains it |

The output of a tool row is its log text, plus the text of `steps/<step_index>/output.txt` when the log
does not already contain it. The path is built from the conversation folder, never from printed text. An
unreadable file affects its own row only (`HOOK_ANTIGRAVITY_STEP_OUTPUT` in the hook failure log).

## Not provided

Antigravity has no compaction event and `SessionStart` carries no source, so there is no automatic
handoff at compaction or at `/clear`. Use `/tl`.

The native shapes were confirmed with Antigravity CLI 1.6.1 on Linux (headless mode). ACP 1.5.20
supplies `transcript_full.jsonl`, while the public hook contract names `transcript.jsonl`; the payload
decides. See [Google Antigravity Hooks](https://antigravity.google/docs/hooks).
