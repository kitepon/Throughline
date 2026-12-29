# ADR 0085: Antigravity summary-run cleanup

Status: accepted (2026-12-29). Design audit by Eternity: conditional pass, findings folded.

## Context

Every Antigravity L1 summary run (`agy -p`) left a saved conversation behind.

## Decision

- The summarizer runs `agy` with `--output-format json` and removes only the conversation that run
  reported: `brain/<id>` first, then `agy conversations clean --yes <id>`. The list entry is the only
  proof that a conversation is our own summary run, so it goes last. A failed cleanup is logged
  (`L1_AGY_CLEANUP_FAILED`) and never changes the summary.

## Not built

No repair of the existing backlog of summary runs.
