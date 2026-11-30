# Antigravity CLI capture and handoff

Throughline owns capture and projection. Antigravity CLI owns the source log and the
Stop event. A standalone installation manages the `throughline` group in
`~/.gemini/config/hooks.json`. BellTeam Runtime is the sole writer on managed seats
and installs the same named group from Throughline's E1 descriptor by passing
`--antigravity`. The default descriptor remains readable by earlier hosts.

## Functions

| Port | Responsibility |
| --- | --- |
| `install`, `uninstall`, `harness-entries --json --antigravity` | Build one native Stop group. Standalone installation manages only that group. In BellTeam, Runtime provisions it in the ACP worker's effective home. |
| `antigravity-hook stop` | Read one native payload on stdin. Verify the conversation and workspace binding, then read the Antigravity-owned JSONL at `transcriptPath`. Return an empty decision so the turn stops normally. |
| Local Throughline DB | Commit the latest successful prompt and final answer as one L2 pair in the `antigravity:<conversationId>` session. The original prompt step index supplies the stable turn identity. Keep the existing fork isolation and source timestamps. |
| `handoff-context --project <path> --json --disclosure silent --sessions recent` | Select and render saved pairs through the existing read-only v1 contract. BellTeam owns startup-file preparation and launch. |

## Data flow

```mermaid
flowchart LR
  Install[Standalone installer or managed E1 writer] --> Hooks[Antigravity native Stop group]
  ACP[ACP and CLI workspace conversation] --> Transcript[Antigravity JSONL]
  ACP -->|Successful Stop JSON| Capture[Throughline Antigravity Stop]
  Hooks --> ACP
  Transcript -->|Latest explicit user and final assistant response| Capture
  Capture -->|Atomic L2 pair, same THROUGHLINE_HOME| DB[(Throughline DB)]
  DB -->|Project-filtered completed turns| Context[handoff-context v1]
  Context -->|Recent context| BellTeam[BellTeam prepares fresh Antigravity session]
```

Capture is synchronous on Stop so a normal completed ACP prompt is readable by the
next startup. A cancelled or failed turn adds no pair. A missing transcript, invalid
binding, or database write failure leaves existing memory intact and reports a fixed
diagnostic without quoting conversation text. Repeated Stop invocations for the
same prompt are idempotent. The supported capture boundary is a successful Stop
event after the hook is configured. The Antigravity log remains read-only and prior
turns without a Stop receipt are outside this capture boundary. The product stores
plain prompt and final-answer text as L2.

The native shape and flush boundary were confirmed with Antigravity CLI 1.5.20 in
both headless and ACP modes on Linux. The payload is authoritative for the log
location: ACP 1.5.20 supplies `transcript_full.jsonl`, while the public hook
contract names `transcript.jsonl`. See
[Google Antigravity Hooks](https://antigravity.google/docs/hooks).
