# ADR 0078: the 現在地 anchor points to L2 instead of repeating it, and recall stamps carry the date

- Status: accepted (2026-12-17)
- Related: [ADR 0016](0016-push-pull-recall-injection.md), [ADR 0034](0034-project-recent-sessions-context.md), tool-efficiency audit C8 (Owner-approved 2026-12-17, zero memory/context loss)

## Context

The push injected on /clear handoff prints the latest user turn and the latest assistant turn twice: once in the 現在地 anchor (each cut to 600 chars) and again in full as the last
two lines of the L2 block right below it. That repeated text (about 2 KB of the 9,500-char budget) carries no information the L2 block lacks. `throughline recall` printed
`[HH:MM:SS]` only, so a seat reading a multi-day session had to guess the day or spend extra calls.

## Decision

1. **Anchor.** A 現在地 line whose source line is emitted in full in the L2 block keeps its label and time and replaces the body with a pointer:
   `（全文は下の「直前の対話」の最後の [user|assistant] 行）`. The latest user and the latest assistant line are, by construction, the last line of that role in L2, so the pointer is
   unambiguous even when several lines share one second. If the L2 line is not emitted in full (older than the budget window, or the newest line cut by the budget), the anchor keeps its
   own 600-char body, so no text is lost. Auto-continuation anchors (止めたターン) are unchanged.
2. **Budget.** `renderBudgetedSections` first assumes every pointer holds, spends the freed characters on L2 (more earlier turns, never fewer), then checks each pointer against the L2
   lines actually emitted; a pointer that did not hold goes back to its body and the render repeats (the set only shrinks, so it ends). The unbudgeted `buildResumeContext` always points (it emits all of L2).
3. **recall.** `throughline recall` (L2 and L1) stamps every line and range as `YYYY-MM-DDTHH:MM:SS` (local time). The stamp is accepted as-is by `throughline detail`. The injected
   L2 block and the guidance keep `HH:MM:SS` (same-day reading; `detail` still resolves it).

## Consequences

- The injection is about 2 KB shorter for a typical handoff, or carries about 2 KB more earlier L2, with the same information.
- Contract: the 現在地 section is a pointer or a body, never both; consumers that parsed the anchor body (none in-repo besides tests) must read the L2 line.
- Diagrams: [current-projections.md](../architecture/current-projections.md) rows for resume-context and recall.
