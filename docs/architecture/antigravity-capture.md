# Antigravity CLI capture and handoff

Throughline owns capture, handoff and projection. Antigravity CLI owns the source log, the hook
events and skills. A standalone installation manages the `throughline` group in
`~/.gemini/config/hooks.json` and the `tl` skill. BellTeam Runtime is the sole writer of the shared
hook file on managed seats and installs the same group from Throughline's E1 descriptor by passing
`--antigravity`. Decisions and the state table are in
[ADR 0082](../adr/0082-antigravity-handoff-and-full-capture.md).

## Functions

| Port | Responsibility |
| --- | --- |
| `install`, `uninstall`, `harness-entries --json --antigravity` | One group: `{"throughline": {"SessionStart": [command], "Stop": [command]}}`. `install` and `install --own-files` place `~/.gemini/config/skills/tl/SKILL.md`; a symlink or a file without the Throughline marker is left alone. |
| `antigravity-hook session-start` | For a new top-level conversation, consume the project baton, merge the predecessor and answer `injectSteps` with one system message. Subagents, forks, replayed events and projects without a baton answer `{}`. |
| `antigravity-hook stop` | Write the baton when the last input is `/tl`. On success, commit every uncaptured completed turn as L2 (following `merged_into`), then L3 for new, latest and L3-less turns, and the lazy L1 step with `agy`. |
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
  Transcript[Antigravity JSONL] --> Capture
  Capture -->|baton, L2, L3, L1| DB
  DB --> Context[handoff-context v1 / recall / detail]
```

## Capture boundary

Capture is synchronous on Stop. A cancelled or failed turn adds no pair. A missing transcript,
invalid binding or database write failure leaves existing memory intact and reports a fixed
diagnostic without quoting conversation text. Repeated Stop invocations for the same prompt are
idempotent. L3 holds thinking, tool input and tool output of every completed turn (each tool call of a
`PLANNER_RESPONSE` is paired with the following `MODEL`/`GENERIC` rows in order), `SYSTEM_MESSAGE` rows
except Throughline's own handoff, and image `media`. An L3 or L1 failure
keeps L2. Turns without a successful Stop are outside the capture boundary. The log stays read-only.

## Not provided

Antigravity has no compaction event and `SessionStart` carries no source, so there is no automatic
handoff at compaction or at `/clear`. Use `/tl`.

The native shapes were confirmed with Antigravity CLI 1.6.1 on Linux (headless mode). ACP 1.5.20
supplies `transcript_full.jsonl`, while the public hook contract names `transcript.jsonl`; the payload
decides. See [Google Antigravity Hooks](https://antigravity.google/docs/hooks).
