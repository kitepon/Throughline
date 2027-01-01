# ADR 0090: OpenCode turns, and completed turns from remote terminals

Status: accepted (2027-01-02 JST). Design audit by Eternity: conditional pass; S7(2) and S11(3) folded, S7(2) with
the model changed by measurement.

## Context

OpenCode has no transcript file, so its turns never reached the memory. On a remote terminal only Claude's lines were
taken: Codex, Grok, Cursor, Antigravity and OpenCode seats left nothing on the server.

## Decision

- `turn-ingest` takes `source: "opencode"`, stored as `opencode:<threadId>`, a non-Claude prefix. It now reads the
  launcher marker, so a clone's or a fork's turns never enter the main seat's memory
  ([contract](../architecture/turn-ingest.md)).
- `remote-ingest` takes completed turns beside Claude's lines
  ([contract](../architecture/remote-ingest.md#turns-of-the-other-ais)). A changed text replaces the stored one,
  unlike `turn-ingest`: the caller replays from the start after a restart.
- L1 of `opencode` sessions is written by OpenCode itself and never falls through to `agy`.

## The OpenCode summary run

`opencode run --standalone --format json --archived --title throughline-l1 --model <model>`, prompt and text on stdin,
in the private `l1-workdir`.

| Item | Value |
| --- | --- |
| Model | `THROUGHLINE_L1_MODEL_OPENCODE`, then `THROUGHLINE_L1_MODEL`, then `gemini-flash-lite-latest` of the seat's own fuel: `google/` when `GEMINI_API_KEY` is set, else `google-ai-plan/`. Never the other fuel: on failure the raw L2 is stored |
| Effort | none |
| Program | `THROUGHLINE_OPENCODE_CLI_BIN`, else `opencode` |
| No tools, no MCP, no global rules | `OPENCODE_CONFIG_CONTENT={"enabled_providers":["<provider of the model>"],"permission":{"*":"deny"}}` and `OPENCODE_CONFIG_DIR` = an empty private folder |
| No second capture | `BELLTEAM_OPENCODE_HOOKS=off`, `OPENCODE_CONFIG_PROJECT_DISABLE=1`, `OPENCODE_DISABLE_PROJECT_CONFIG=1`, beside the usual recursion guard |
| Quiet start | `OPENCODE_DISABLE_AUTOUPDATE=1`, `OPENCODE_DISABLE_FREE_MODELS=1`, `OPENCODE_DISABLE_FILEWATCHER=1` |
| Keys | on `google-ai-plan` the child gets none of `GEMINI_API_KEY`, `GOOGLE_API_KEY`, `GOOGLE_GENERATIVE_AI_API_KEY` |
| Summary | the joined `text` parts, only with a `step_finish` of reason `stop`, no `error` event and no `tool_use` event |
| Clean-up | `opencode session delete --standalone <sessionID>` with the same environment, always, also after a failure or a timeout when the output named the session; a failed clean-up is logged (`L1_OPENCODE_CLEANUP_FAILED`) and never changes the summary |

Measured on OpenCode 2.7.0, 2027-01-02, with a Google AI Ultra sign-in:

| Check | Result |
| --- | --- |
| Models offered | `gemini-flash-lite-latest` in both fuels; `gemini-2.5-flash` in neither |
| Default run asked to call a tool | it ran a shell command |
| With the deny and the empty config folder | no tool ran; input 410 tokens instead of 14,733 |
| Invalid API key | an `error` event, **exit code 0**, and a saved session |
| `session delete` | worked after a good run and after the failed one |

Not measured: a summary with a valid API key.

## Consequences

- A killed run whose output named no session can leave one archived session behind.
- `throughline detail` shows no tool rows for these turns.
