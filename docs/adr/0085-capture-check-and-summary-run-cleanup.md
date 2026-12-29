# ADR 0085: Capture check and summary-run cleanup

Status: accepted (2026-12-29). Design audit by Eternity: conditional pass, findings folded.

## Context

BellTeam runtime retention wants to delete host conversation logs and needs to know whether Throughline
already holds everything in one. A cursor, a timestamp or a turn count is not proof. Separately, every
Antigravity L1 summary run (`agy -p`) left a saved conversation behind.

## Decision

- `throughline captured` re-reads the host's log with the parser capture uses and compares it with the
  database, read-only. No schema change and no new state. Doubt never answers `yes`.
  `not_applicable` needs positive evidence from the host's own data.
- `conversation_summaries.db` has no published interface; one read-only adapter in
  `src/hosts/antigravity.mjs` holds that access. Without it there is no evidence, never a guess.
- The summarizer runs `agy` with `--output-format json` and removes only the conversation that run
  reported: `brain/<id>` first, then `agy conversations clean --yes <id>`. The list entry is the only
  proof that a conversation is our own summary run, so it goes last. A failed cleanup is logged
  (`L1_AGY_CLEANUP_FAILED`) and never changes the summary.

## Not built

No batch input, delete command, forced `yes`, or repair of the existing backlog of summary runs.
