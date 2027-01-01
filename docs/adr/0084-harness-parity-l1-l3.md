# ADR 0084: L1–L3 harness parity and per-harness L1 summarizer

Status: accepted (2026-12-25 JST). Design audit by Eternity: conditional pass, C1-C6 and N1-N2 folded.
Supersedes the cross-harness summarizer ladder of [ADR 0015](0015-l1-summarizer-model-effort-ratio.md)
(its ratio contract stays). Changes the Codex Stop failure behavior of
[ADR 0028](0028-l1-summarizer-backend-failure-code.md) and [ADR 0041](0041-l1-summarizer-backend-unrecovered.md).

## Context

Claude extracted L3 only for the latest turn, so a missed Stop lost tool I/O for good while L2 recovered.
Other harnesses captured different subsets of L2/L3, and L1 ran a Codex-then-Haiku ladder whatever the host.

## Decision

### L3

- Every completed turn found in the transcript is backfilled: newly captured turns, the current turn, and any
  turn that has L2 but no `details` row (`src/detail-backfill.mjs`).
- All five kinds get a non-null deterministic `source_id`. Sidechain entries are excluded.
- Codex adds `thinking` (plain `reasoning.summary` / `content` only), `image` and `system` (developer/system
  messages except AGENTS.md, hook prompts and Throughline's own handoff). These three never create a turn or
  change turn numbering, and their ids come from `payload.id` or the absolute byte offset of the row.
- Antigravity backfills all completed turns, including `SYSTEM_MESSAGE` rows (except Throughline's handoff)
  and image `media`.
- Grok keeps tools and reasoning outside `message` (`tool_calls`, `tool_result`, `reasoning` rows); the shared
  extractor reads that shape. Cursor records tool calls without ids or results, so only tool inputs exist there.
- `remote-ingest` projects L3 into the per-Bot intake DB.

### L1

Each host summarizes with its own CLI, lowest tier, effort `low`; failure stores the raw L2.

| host | CLI | model | effort |
| --- | --- | --- | --- |
| claude (also remote intake) | `claude -p` | `haiku` | `low` |
| codex | `codex exec` | `gpt-6-luna` | `low` |
| grok | `grok --prompt-file` | `grok-4.7` | `low` |
| cursor | `cursor-agent` (POSIX fallback `agent`) | `composer-2.5` | none |
| antigravity, gemini-web | `agy` | `gemini-helium-low` | in the model name |
| opencode | `opencode run` ([ADR 0090](0090-opencode-and-remote-turns.md)) | `gemini-flash-lite-latest` of the seat's fuel | none |

- `THROUGHLINE_L1_MODEL_<HOST>` / `THROUGHLINE_L1_EFFORT_<HOST>` win over the global
  `THROUGHLINE_L1_MODEL` / `THROUGHLINE_L1_EFFORT`. A global model now applies to every host.
- A missing program is not retried. Only Claude retries other failures (as before).
- Codex Stop stores raw L2 and exits 0; the 24 h recovery record counts raw fallbacks and is cleared by a
  Codex summary. Explicit `codex-summarize` and Codex automatic handoff stay strict.
- `turn-ingest` and `remote-ingest` acknowledge first and start a detached `l1-worker` (one per session,
  lock reclaimed when the owner is dead or after 120 s).
- Summarizer children get `THROUGHLINE_IN_L1_SUMMARIZER=1` (plus the older two names); every hook exits at
  once inside them, answering `{}` to Antigravity and Cursor.

## Consequences

- Claude-primary no longer needs a Codex login, but `claude -p` must be able to authenticate from a hook;
  where it cannot, L1 is the raw L2 and `L1_SUMMARIZER_RAW_L2` is logged.
- Cursor and Antigravity take prompt and text as one argument. A turn beyond the OS argument limit, or a
  Windows batch shim without a `.ps1` sibling (quotes, `%` and line breaks cannot pass `cmd.exe`), falls back
  to raw L2.
- `throughline detail` still omits `thinking` rows.
