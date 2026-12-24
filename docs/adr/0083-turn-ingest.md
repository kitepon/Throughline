# ADR 0083: Completed-turn intake for hosts without hooks

Status: accepted (2026-12-24). Design audit by Eternity: conditional pass, R1-R5 folded.

## Context

BellTeam `gemini-web` seats answer through a web chat: there is no hook and no transcript file, so
their turns are missing from the project's memory when the seat falls back to a CLI, and the reverse
direction already works through `handoff-context`. `remote-ingest` takes Claude transcript bytes into
a per-Bot private DB that `handoff-context --project` never reads, so it does not fit. The Owner asked
for the two-way handoff on 2026-12-24.

## Decision

Add one public write port, `turn-ingest`, that takes completed user/assistant pairs and stores them
in the shared DB under `gemini-web:<threadId>`. No schema change. Contract, state table and failure
codes are in [turn-ingest](../architecture/turn-ingest.md).

- The caller owns turn numbering and passes the original prompt without injected memory.
- Same number and same text is a no-op; different text is refused and the batch rolls back, so a
  numbering fault cannot overwrite stored memory.
- Recency comes from `completedAt` (future values clamped to now), not from ingest time.
- A refused number is reported so the caller can go on; rewritten history continues under a new `threadId`.
- No `--fork` in v1: the only consumer does not send forked turns, and an unused write port cannot be accepted.
- `gemini-web:` joins the non-Claude prefixes so Claude's automatic predecessor never absorbs it.

## Consequences

`source` accepts only `gemini-web`; another hook-less host needs a new value and its own prefix.
These turns have no L1 summary or L3, so old turns are reachable through `recall --l2` only.
