# ADR 0089: Claude turns are identified by the time of the request

- Status: accepted
- Date: 2026-12-30

## Context

`turn_number` is the position of a text row in the transcript. For hosts whose transcript is append-only, a turn
counted as stored when one of its answer positions existed in `bodies`. After a power loss, rows that were already
stored can be missing from the file (replaced by NUL or cut). Positions move back, the next real turn lands on a
stored position, and it was skipped while Stop exited 0.

## Decision

1. A turn whose user row has a timestamp is stored when `bodies` has, for the same origin, a user row with that
   `created_at` and an assistant row under the same number, or else an assistant row whose `created_at` equals a
   fragment timestamp (the last fragment wins). A user-only row does not count.
2. A turn without a user timestamp keeps the position check.
3. A stored turn keeps its stored number (receipts and L3, ADR 0065).
4. A new turn takes its position; if the origin already uses it, 1,000,000 is added until it is free (ADR 0056).
5. `backfillBodies`, `isLogicalTurnCaptured` and `captureInFlightTurn` share `readStoredTurns`. The in-flight
   capture also counts a user-only row with the request time.
6. The lookup that decides an insert and the number choice run inside `BEGIN IMMEDIATE`. A Stop with nothing new
   opens no write transaction.
7. `auditor-context` and `caveat-context` compare the request time of the latest stored pair instead of the
   position. No CLI flag or output field changes.

Grok (`rewritesTranscript`) keeps ADR 0056. No schema change or migration.

## Limits

- Two turns of one file with the same request time in milliseconds: the second is taken as stored.
- A lost request row before capture: its answer joins the previous turn, as before.
- Rows without a user timestamp (all Cursor sessions) keep the position check, so the defect remains there.
- Rows older than 0.6.0 carry the save time as `created_at`; resuming such a session stores the turn once more.
- L3 rows that 0.29.1 saved under a skipped turn's number stay there.
