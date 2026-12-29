<p align="center">
  <img src="https://raw.githubusercontent.com/kitepon/Throughline/main/.github/og.png" alt="Throughline — a whale family carrying direction and memory across changing boundaries" width="100%">
  <br>
  <sub><em>This image represents continuity that preserves relationships, direction, and memory even as environments and boundaries change.</em></sub>
</p>

# Throughline

[![npm version](https://img.shields.io/npm/v/throughline.svg?color=cb3837&logo=npm)](https://www.npmjs.com/package/throughline)
[![license](https://img.shields.io/npm/l/throughline.svg?color=blue)](LICENSE)
[![node](https://img.shields.io/node/v/throughline.svg?color=339933&logo=node.js&logoColor=white)](https://nodejs.org)
[![CI](https://github.com/kitepon/Throughline/actions/workflows/test.yml/badge.svg)](https://github.com/kitepon/Throughline/actions/workflows/test.yml)

**English** · [日本語](README.ja.md)

[Quick Start](#in-30-seconds) · [Architecture & ADRs](docs/adr/) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md) · [Changelog](CHANGELOG.md) · [Releases](https://github.com/kitepon/Throughline/releases) · [License](LICENSE) · [BellTeam](https://bellteam.kitepon.dev/)

> **Cut ~90% of your AI coding assistant's context usage across Claude Code, Codex, Grok, Cursor, and Antigravity CLI while keeping the memory that matters.**
> Throughline separates conversation by **content type**: human-readable text stays in active context, while machine-generated tool I/O retires to local SQLite. Same decisions, same continuity, ~90% lighter.

Built and maintained by [Quo](https://x.com/QLyun35332) at [kitepon.dev](https://kitepon.dev/en), powering continuous session memory in [BellTeam](https://bellteam.kitepon.dev/).

## In 30 seconds

```bash
npm install -g throughline
throughline install     # registers hooks/skills and provisions the VS Code monitor task
```

That's it. Open any Claude Code session and your turns flow into
`~/.throughline/throughline.db` automatically. In VS Code, `/clear` resumes
through the `SessionStart source='clear'` auto path. Claude Desktop does not
emit that source, so type `/tl` before `/clear` there. Use `/tl` before any
other boundary, such as a brand-new chat or a VS Code restart, when you want
to name the predecessor exactly.

Grok Desktop is also a first-class host. `throughline install` writes
`~/.grok/hooks/throughline.json`. On Grok, `/tl` does not inject into the
current window — it starts a new Terminal seat. See below.

Cursor is also a first-class host. `throughline install` upserts
`sessionStart` / `beforeSubmitPrompt` / `stop` into `~/.cursor/hooks.json` and
leaves other tools' existing hooks in place. Capture reads Cursor `agent-transcripts` jsonl.
Handoff injection uses `sessionStart` `additional_context`. `/tl` does not
auto-launch a successor Cursor chat — the next new conversation drinks the
baton. See [ADR 0022](docs/adr/0022-cursor-host-capture.md).

Antigravity CLI is also covered. `throughline install` adds `SessionStart` and
`Stop` hooks to `~/.gemini/config/hooks.json` and a `/tl` skill. Prompts, final
replies and tool input/output are recorded; type `/tl`, then start a new
conversation in the same project to carry the memory over. Antigravity has no
compaction event, so there is no automatic continuation. Launchers can also use
the read-only [handoff context](#read-only-handoff-context-for-local-launchers).
See [Antigravity capture and handoff](docs/architecture/antigravity-capture.md).

<details>
<summary><b>Also using Codex?</b> Global install registers Codex hooks too — click for details.</summary>

Global install also registers Codex `UserPromptSubmit`, `PostToolUse`, `Stop`, and
`PreCompact(auto)` hooks in `$CODEX_HOME/hooks.json` (default `~/.codex/hooks.json`) and enables
`[features].hooks = true` in `~/.codex/config.toml`. The deprecated
`[features].codex_hooks` line is removed if present, because Codex warns about
it and treats it as an alias of `hooks`. The Codex hooks invoke the installed
`bin/throughline.mjs` through an absolute Node path, so Codex App Server PATH
differences do not hide the command. They are registered synchronously
(`async: false`), matching the Codex hook behavior verified in Caveat. Existing
non-Throughline Codex hooks are preserved. The prompt and tool-loop hooks capture
rollout memory and write monitor state, but they do not inject `$throughline` at
usage thresholds; token-monitor is display-only and is never an auto-refresh
trigger. It also installs a global `$throughline` Codex skill. Bare
`$throughline` starts a new Codex thread through app-server, injects Throughline
DB handoff memory as a developer item, and opens that thread in the selected
host; ask explicitly for current-thread rollback diagnostics when you want the
guarded `trim --execute --host codex` surface.

For hook approval after registration and the Windows launch conditions, see [Codex diagnosis and recovery](#codex-windows).

</details>

<details>
<summary><b>Also using Grok?</b> Global install registers Grok hooks — click for details.</summary>

Global install writes `~/.grok/hooks/throughline.json` with absolute `node` +
installed `bin/throughline.mjs` for SessionStart, UserPromptSubmit, and Stop.
Do not register a bare `throughline` command: Grok Desktop's GUI PATH will not
see it. On Windows, Grok runs hook commands through PowerShell, so each command
starts with the call operator (`& "C:\...\node.exe" ...`).

Turns are stored as `grok:<sessionId>`. L2 is recovered from
`~/.grok/sessions/<encodeURIComponent(cwd)>/<id>/chat_history.jsonl`.
Grok does not feed UserPromptSubmit stdout or a rewritten `chat_history.jsonl`
into the live model prompt.

After `/tl` on a Grok session whose `handoff-context` is `ready`, Throughline
writes the baton and then runs:

```bash
throughline grok-continue --session grok:<id>
```

cwd is the source session's `project_path`, not the caller's cwd. The first
user text is preamble + the handoff-context body + continue + wait. Missing
context or project_path does not spawn. Claude `/tl`, Codex `/tl`, and Grok
`/clear` do not launch this CLI. Do not use aiterm, `--rules`, or `--from`.
macOS Terminal only.

The new seat is a top-level directory under
`~/.grok/sessions/<encodeURIComponent(cwd)>/`. Desktop Inactive folding is
not the success condition. A source with no L2 (including a `merged_into`
chain member with zero bodies) does not spawn — open a fresh chat, exchange
one or two turns, then `/tl`.

</details>

## Automatic continuation (Codex Desktop and Claude Code)

Automatic continuation replaces the host's own auto-compaction. Before compaction runs, Throughline stops the old turn, starts a successor conversation in the same project with the memory injected, and sends one continuation instruction. It is **off by default**; the commands below enable, inspect and disable it per host. The full behavior, constraints and ADR links are in [README.ja.md](README.ja.md#codex-desktopの自動継続) (Japanese) and in the [ADRs](docs/adr/).

```bash
# Codex Desktop (default host)
throughline auto-handoff enable --project /absolute/project/path
throughline auto-handoff status --json
throughline auto-handoff disable

# Claude Code
throughline auto-handoff enable --host claude --project /absolute/project/path
throughline auto-handoff status --host claude --json
throughline auto-handoff disable --host claude
```

- **Scope:** omit `--project` to cover every project. Codex and Claude settings are independent. Manual `/compact`, compaction inside a subagent and `claude -p` script runs are never continued automatically.
- **Codex Desktop:** `enable` turns auto-handoff on and checks the approval of the `PreCompact(auto)` hook through the official API; `install` registers that hook for every Codex user (the same hook set whether or not auto-handoff is on, ADR 0074) and it returns at once while auto-handoff is off. Verified on real macOS, Windows (from 0.16.6) and Linux (from 0.16.7) Codex Desktop; VS Code and CLI are unverified. A bundled Codex 0.162 or newer needs Throughline 0.16.7 or newer.
- **Claude Code:** `enable` registers the `PreCompact`, `PreToolUse` and `Stop` hooks (`disable` removes them). Each tool call and each turn end runs one extra hook, which returns immediately in non-successor conversations. Linux and macOS use `claude --bg`; Windows starts a hidden terminal directly.
- **Memory handed over:** the latest 20 turns as L2 full text, older turns as L1. Tool results and thinking are not injected; `auto-handoff detail` returns the frozen L2/L3 by handoff ID, origin and turn, also across A→B→C chains.
- **Safe failure:** if the summary is not ready within 20 seconds, or a worker fails to start, Throughline warns and leaves the old turn, goal and compaction untouched; it does not record a successful handoff. After the old turn is stopped, failures and unknown results keep a fixed reason code and never resend the instruction automatically. A running Codex goal (`/goal`) defers the switch (`handoff_active_goal_conditional_resume_unavailable`; [ADR 0070](docs/adr/0070-codex-memory-preparation-before-source-stop.md)). A failure opens a local explanation page.
- **Old conversations:** input that reaches a handed-off Claude conversation is blocked and forwarded to the successor ([ADR 0062](docs/adr/0062-claude-handed-off-conversation-blocks-input.md), [ADR 0063](docs/adr/0063-claude-handed-off-input-is-forwarded-to-successor.md)). Moving the successor into Claude Desktop is opt-in via `THROUGHLINE_AUTO_HANDOFF_OPEN=origin|desktop|off` ([ADR 0051](docs/adr/0051-claude-successor-desktop-move-is-opt-in.md)).

```bash
throughline auto-handoff status --operation <handoff-id> --json
throughline auto-handoff resume --operation <handoff-id> --json   # Codex; same handoff and known successor are reused
throughline auto-handoff successor --thread <codex-thread-id> --json                 # read-only: current continuation
throughline auto-handoff successor --host claude --thread <claude-session-id> --json
```

`current_thread_id` (Codex) or `current_session_id` (Claude) is the current continuation, or the given ID itself when there is no successor. While `pending.in_flight` is true (Claude: `pending.state` is `requested`) a handoff is in progress.

Evidence and verification scope: [Codex](https://github.com/kitepon/Throughline/blob/main/evidence/2026-10-03-codex-auto-continuation.md), [Windows](https://github.com/kitepon/Throughline/blob/main/evidence/2026-10-08-windows-codex-auto-handoff.md), [Linux](https://github.com/kitepon/Throughline/blob/main/evidence/2026-10-08-linux-codex-auto-handoff.md), [Claude Code](https://github.com/kitepon/Throughline/blob/main/evidence/2026-10-05-claude-auto-handoff.md).

## Ownership boundary

This repository owns installation, configuration, state, schema and migrations,
diagnostics, recovery, updates, and release decisions. Throughline works on its
own through the documented CLI and does not require a factory controller.
[dotagents](https://github.com/kitepon/dotagents) may wire Throughline into the
kitepon.dev development factory, but it integrates the product rather than
owning its state or controlling its lifecycle.
Hosts choose where state lives with `THROUGHLINE_HOME`, ask where it is with
`throughline storage locate --json`, and back it up with `throughline storage export`;
they never read or write inside it by their own knowledge of the layout
([ADR 0073](docs/adr/0073-storage-location-and-export-contract.md)).
MarkItDown is a separately managed third-party CLI.

## How it compares

| | **Throughline** | `/clear` (built-in) | `/compact` (built-in) | MemGPT / SummaryBufferMemory |
|---|---|---|---|---|
| **What it does** | retire tool I/O to SQLite, keep text in-context | wipe the whole window | LLM-summarize the whole window | recency-based summarize |
| **Compression axis** | content **type** (text vs tool I/O) | none — full wipe | **recency** (uniform) | **recency** (uniform) |
| **Memory after the boundary** | ✅ recent turns verbatim (whole, budget-packed) + everything older via `recall` pull + L3 on demand | ❌ zero | △ lossy single summary | △ lossy summary |
| **Tool I/O handling** | retired to L3, retrievable by `/sc-detail HH:MM:SS` | gone | folded into summary, unreadable | folded into summary |
| **Coding-assistant fit** | high — tool I/O is the heavy 80% | low — you lose the thread | medium — but irreversible | medium |
| **Auto-inheritance risk** | low (`/tl` names the predecessor; VS Code `/clear` freezes one transcript-backed candidate) | n/a | n/a | high |
| **Runtime deps** | `aiterm-steer-delivery`; optional `node-pty` (SQLite is built in to Node 22.13+) | n/a | n/a | many |
| **Multi-session token monitor** | ✅ real `message.usage` / Codex rollout `token_count` | — | — | — |

**Short version**: `/clear` throws everything away, `/compact` blurs everything together, Throughline keeps the *text* you wrote verbatim and only retires the *tool output* — which is where 80% of the bloat lives.

<details>
<summary><b>Why this matters — the 80% tool-I/O problem</b></summary>

In a typical Claude Code session, **80% of the context window is tool I/O** —
file reads, Bash output, grep results. This data is consumed the moment Claude
acts on it, but it stays in the context forever, pushing you toward the window
limit.

```mermaid
xychart-beta
    title "Context after 50 turns of coding work (typical session)"
    x-axis ["Without Throughline", "After /clear + Throughline resume"]
    y-axis "Tokens in context" 0 --> 140000
    bar [125000, 13000]
```

```
Without Throughline (50 turns, no /clear):
  user/assistant text  ~25,000 tok  ████
  tool I/O (80%)      ~100,000 tok  ████████████████
                       ≈ 125,000 tok total

With Throughline (50 turns → /clear → resume):
  resume injection      ~3,000 tok  ▌  (recent L2 turns, whole, ≤ 9,500 chars)
  older memory          0–10,000 tok   (pulled only when needed: recall --l2 / --l1)
  tool I/O                  0 tok      (retired to SQLite, on-demand via detail)
                       ≈ 13,000 tok worst case — 90% lighter
```

Throughline separates conversation content by **type, not time**: human-readable
conversation stays in-context, machine-generated tool output retires to L3.
Unlike MemGPT or LangChain's SummaryBufferMemory which compress by **recency**
(old = summarized), this is purpose-built for coding assistants where tool I/O
is heavy but transient.

The retired L3 data isn't lost — Claude can pull it back on demand via
`throughline detail <time>` when a past turn's tool output becomes relevant
again.

Throughline also ships a multi-session **token monitor** that reads real
Anthropic API usage from the transcript JSONL (no `length / 4` heuristics).

</details>

---

## Three-layer memory model

```mermaid
flowchart LR
    T["Live turn<br/>user · assistant · tools · thinking"]
    T --> H["Stop hook"]
    H --> L2[("L2 · bodies<br/>verbatim text")]
    H --> L3[("L3 · details<br/>tool I/O · thinking")]
    H -. "async<br/>summarizer" .-> L1[("L1 · skeletons<br/>one-liners")]

    L2 -- "recent turns, whole<br/>(9,500-char budget)" --> S["Next session's first prompt<br/>injection"]
    L2 -. "rest of the window<br/>throughline recall --l2" .-> S
    L1 -. "everything older<br/>throughline recall --l1" .-> S
    L3 -. "on demand · throughline detail" .-> S

    classDef l1 fill:#3aa0ff,stroke:#1a1f2e,color:#fff
    classDef l2 fill:#7c5cff,stroke:#1a1f2e,color:#fff
    classDef l3 fill:#4a5568,stroke:#1a1f2e,color:#fff
    class L1 l1
    class L2 l2
    class L3 l3
```

| Layer | Name       | Where it lives        | Content                                                               | Cost per turn |
| ----- | ---------- | --------------------- | --------------------------------------------------------------------- | ------------- |
| **L1** | Skeleton  | pulled on demand (`recall --l1`) | one-line summary of the turn (the host's own CLI, lowest-tier model; ADR 0084) | ~10 tok       |
| **L2** | Body      | injected while the budget lasts; rest via `recall --l2` | user text + assistant reply, verbatim                                 | full natural  |
| **L3** | Detail    | SQLite only           | tool I/O, system messages, images, **extended thinking** (on-demand)  | heavy, retired |

The layers are **complementary and disjoint** — nothing is duplicated across
them. Captured Claude extended thinking is stored at L3 (`kind='thinking'`).
The budgeted Claude resume injection excludes Thinking. The current
`throughline detail <time>` renderer displays tool, system, image, and legacy
rows but omits `thinking` rows; it cannot currently retrieve their text.
Codex manual handoff renderers can include captured latest Thinking from the
record, while Codex automatic handoff excludes it.

At the **first user prompt** of the next session (two-phase handoff, ADR
0014), Throughline rebuilds the context from SQLite and injects it as plain
text (push/pull design, ADR 0016):

- The **most recent turns** are injected as full L2 (`bodies`) text — packed
  whole-turn, newest-first, as many as fit the ~9,500-char budget
- **L1 (`skeletons`) one-liners are not injected** — a guidance section with
  ready-to-run `throughline recall --l2|--l1` commands is injected instead,
  so older memory is pulled only when needed
- L3 stays in SQLite and is retrieved on demand via `/sc-detail <time>`

L1 summaries are generated lazily: for sessions that stay under 20 turns, no
external summarizer is invoked. Summaries target a **compression ratio**
(default 1/5 of the source turn, configurable via `THROUGHLINE_L1_RATIO`;
invalid values are an explicit error, not a silent default). Each host is
summarized by its own CLI at the lowest tier with effort `low`
([ADR 0084](docs/adr/0084-harness-parity-l1-l3.md)): `claude` `haiku`, `codex`
`gpt-6-luna`, `grok` `grok-4.7`, `cursor-agent` `composer-2.5`, `agy`
`gemini-helium-low`. Override with `THROUGHLINE_L1_MODEL_<HOST>` /
`THROUGHLINE_L1_EFFORT_<HOST>` (or the global pair). If the call fails, the raw
L2 is stored as L1. No API key is required. The explicit `codex-summarize`
command reports failures instead.

All three layers (L1/L2/L3) have working write paths as of schema v5.
`/sc-detail HH:MM:SS` returns user/assistant text (L2) plus a kind-grouped view
of tool inputs, tool outputs, and hook output captured at L3 for that turn.

---

## Inheritance: `/tl` writes a baton; VS Code `/clear` uses `source='clear'`

Throughline supports two inheritance paths. A `/tl` baton names one predecessor
exactly. If no eligible baton exists, the VS Code `/clear` path can use the
`SessionStart source='clear'` signal to freeze one transcript-backed predecessor.
The baton is checked first.

```mermaid
flowchart LR
    U["User types<br/>/tl"] -->|UserPromptSubmit| W["writeBaton<br/>(session_id + TTL 1h)"]
    W --> B[("handoff_batons<br/>SQLite")]
    M["VS Code<br/>/clear"] -->|SessionStart source='clear'| X["freeze predecessor<br/>no baton"]
    D["Claude Desktop<br/>/clear"] -->|source='startup'| N["no automatic handoff<br/>use /tl first"]
    NS["Next SessionStart<br/>(registers intent only)"] --> FP["First user prompt<br/>(proof the session is real)"]
    FP --> C{"baton<br/>present?"}
    B -.-> C
    X -.-> C
    C -->|yes| P1["baton path<br/>(primary)<br/>merge that exact predecessor"]
    C -->|no, source='clear'| P2["auto path<br/>(fallback)<br/>predecessor frozen at SessionStart"]
    C -->|no, source!='clear'| P3["fresh session<br/>no merge"]
    P1 --> INJ["inject L2 turns + recall guidance<br/>(budgeted ≤ 9,500 chars)"]
    P2 --> INJ

    classDef primary fill:#7c5cff,stroke:#1a1f2e,color:#fff
    classDef fallback fill:#3aa0ff,stroke:#1a1f2e,color:#fff
    classDef neutral fill:#4a5568,stroke:#1a1f2e,color:#fff
    class P1 primary
    class P2 fallback
    class P3,INJ neutral
```

### baton path: `/tl` → deterministic inheritance

When the user types `/tl`, the `UserPromptSubmit` hook writes a handoff baton
with **that session's `session_id`** into the
`handoff_batons` table. The next new session consumes the baton **at its
first user prompt** (eligibility: the session must have been born within the
1-hour TTL after the baton was written) and merges that exact predecessor's
memory, regardless of the `source` value.

Why the first prompt and not `SessionStart` itself: Claude Code can fire
multiple `SessionStart` hooks for the same project within a few hundred
milliseconds, and some of them never materialize into a real session (no
transcript is ever written). At `SessionStart` time a real session and such a
"ghost" are indistinguishable — even a real session's transcript file appears
only ~0.5s **after** the hook fires. A ghost that consumed the baton first
would silently swallow the predecessor's memory while the real session
started empty. Deferring consumption to the first user prompt closes this:
a ghost never submits a prompt, so it can never take the baton (ADR 0014).

This path is deterministic: it names the predecessor by id rather than
guessing, so it is the explicit path for multi-window work and for hosts that
do not emit `source='clear'`.

```
/tl: Session A → /tl → (/clear, new chat, or restart) → Session B (consumes A's baton)
```

### auto path: VS Code `source='clear'` → frozen predecessor

The built-in `/clear` command does **not** reach `UserPromptSubmit` on the
tested Claude Code clients. VS Code instead sends `SessionStart source='clear'`.
When no baton is present, Throughline resolves the most recent unmerged session
for the same project **at `SessionStart` time** (freezing that choice, and
skipping candidates that have no transcript — i.e. ghosts) and performs the
merge + injection at the session's first user prompt.

Set `THROUGHLINE_DISABLE_AUTO_HANDOFF=1` in your environment to opt out of
this path. The env var does not disable explicit `/tl` batons.

Claude Desktop neither forwards built-in `/clear` to `UserPromptSubmit` nor
emits `SessionStart source='clear'`; use `/tl` before `/clear` there. The
cross-client measurements and upstream report are recorded in the archived
[`docs/12_desktop_clear_handoff_plan.md`](docs/archive/12_desktop_clear_handoff_plan.md).

### What gets injected

Both paths inject the **same** curated memory (push/pull design, ADR 0016):

- A **"現在地 (latest exchange)"** anchor re-surfaces the
  most recent user directive and the most recent assistant turn directly under
  the header, each truncated to 600 characters
- A **pull guidance section** (always present) with ready-to-run
  `throughline recall` commands — session id, an ISO-ms boundary, and turn
  counts are baked in at injection time
- L2 verbatim: as many of the most recent turns as fit the ~9,500-char
  injection budget, packed whole-turn (typically 7–8 turns; more for light
  conversations). **L1 summaries are not injected** — the rest of the
  20-turn window is retrieved verbatim via `throughline recall --l2`, and
  everything older via `throughline recall --l1` (summarized turns show
  their L1 line; unsummarized ones are listed explicitly with a
  `throughline detail` pointer)
- L3 references (`throughline detail <time>` retrieval commands, attached
  inline to each L2 row; bodies stay in SQLite)

The injection is reframed as **"resuming an interrupted task"** rather than
"reading past logs". The L2 verbatim already contains the last assistant
turn — what Claude was about to do next — so no separate memo or extended
thinking section is injected. The current-state anchor exists because, on
long L2 windows, attention can fixate on the *first* L2 entry (the oldest
turn in the window) and misread an old plan discussion as the current task;
pinning the latest exchange at the top of the injection prevents that drift.

Each merged row keeps its `origin_session_id`, so repeated handoffs
accumulate memory through chains:

```text
VS Code:
S1 (4 turns) --/clear--> S2 (auto-merges S1, adds 3 turns) --/clear--> S3 (auto-merges S2, adds 5 turns)
                         origin=S1×4                                   origin=S1×4, S2×3, S3×5
```

---

<details>
<summary><b>Codex trim</b> — operator-level details (click to expand)</summary>

## Codex trim

Codex support projects the same `HandoffRecord` into a `throughline_handoff` JSON block.
Claude hooks, slash commands, transcript parsing, and `/tl` baton handoff remain available.

Useful inspection commands:

```bash
throughline handoff-preview --session <id>
throughline codex-summarize --session codex:<thread-id> --json
throughline codex-resume --session codex:<thread-id>
throughline codex-resume --session codex:<thread-id> --format handoff
throughline codex-handoff-start --session codex:<thread-id>
throughline codex-handoff-start --session codex:<thread-id> --execute --open-host desktop
throughline codex-handoff-smoke --session codex:<thread-id>
throughline codex-handoff-model-smoke --session codex:<thread-id> --dry-run --json
THROUGHLINE_EXPERIMENTAL_CODEX_HANDOFF_MODEL_SMOKE=1 \
  throughline codex-handoff-model-smoke --session codex:<thread-id> --json
throughline codex-resume --session codex:<thread-id> --format item-json
printf '**Next move**: continue the Codex implementation\n' \
  | throughline codex-resume --session codex:<thread-id> --memo-stdin
printf '**Next move**: continue the Codex implementation\n' \
  | THROUGHLINE_EXPERIMENTAL_CODEX_MODEL_VISIBLE_SMOKE=1 \
      throughline codex-visibility-smoke --session codex:<thread-id> --memo-stdin \
        --request-timeout-ms 150000 --json
THROUGHLINE_EXPERIMENTAL_CODEX_MODEL_VISIBLE_SMOKE=1 \
  throughline codex-visibility-smoke --session codex:<thread-id> \
    --resume-after-inject --request-timeout-ms 180000 --json
throughline codex-threads --limit 5
```

L2→L1 uses the host's own CLI and keeps the raw L2 if it fails; the explicit
`codex-summarize` command reports its failures instead.

**Codex current-thread rollback / inject is explicit-only.** The 2026-05-06
incident initially looked like a rolled-back user prompt could reappear after
VS Code restart / reconnect, and later live experiments showed token usage can
drop briefly and then return in the same thread. For that reason, Codex hooks do
not perform automatic current-thread refresh. `throughline trim --execute --host
codex` remains available as an explicit diagnostic current-thread path when
injectable DB memory is available. Bare `$throughline` instead starts a new
thread with the handoff prompt, matching the safer Claude-style handoff model.

`throughline codex-host-primitive-audit` can inspect the installed Codex
app-server schema read-only. On the current tested Codex CLI, it finds
`thread/rollback`, `thread/inject_items`, and new-thread primitives, but no
current-thread primitive that either clears/rewrites retained rollback sources
or isolates/projects them away from model-visible input. This is now diagnostic
evidence only, not an execute blocker. The audit also emits a host-agnostic same-thread repair contract:
a passing design needs a current-thread non-resurrection primitive, rollback
non-resurrection guarantee, memory reinjection, post-repair read verification,
and a restart / reconnect non-resurrection smoke. VS Code evidence can inform
that contract, but it is not itself the repair primitive.

Dry-run and preflight also inspect planned rollback risk. If the user text that
would be removed is already present in Codex `compacted.replacement_history`,
Throughline reports `Planned rollback restore safety: risk` as diagnostic
context, but it no longer refuses preflight or execute on that basis.

The intended memory contract remains:
older turns come back as L1 summaries, the latest 20 turns come back as full L2
conversation bodies, and L3 remains detail references instead of inline tool
payloads. Throughline never guesses the active Codex thread: use
`throughline codex-threads` to inspect read-only rollout candidates, then pass
the chosen id explicitly. If a wrapper or host exports
`THROUGHLINE_CODEX_THREAD_ID` or `CODEX_THREAD_ID`, `throughline trim --host
codex` treats that as a current-thread identity signal; the CLI flag still wins
when both are present. Throughline does not fall back to "latest rollout"
guessing. When the chosen Codex thread has a current-project rollout,
`throughline trim` can use the rollout as the trim source even if the
Throughline DB has no captured Codex turn bodies; rollback events in the rollout
are applied before the rollback plan is built. When DB memory exists, the
injected memory is built from the Throughline DB rather than from the rollout
preview; guarded execute refuses instead of injecting a rollout preview when
Throughline DB memory is absent. During Codex
preflight, Throughline also compares the rollout active-turn count with
app-server `thread/read` / `thread/resume` counts. The separate read-only
`codex-restore-smoke` also checks paginated `thread/turns/list` counts across
fresh app-server processes. These are live app-server guards only; they are not
by themselves a durable restart-safe proof. The guarded
execute path is enabled by explicit `--execute`; it may still report
`execute-sent-live-only` or `execute-unverified` if durable rollout evidence is
not observed. Throughline reports `execute-durable-verified` when the rollout
records a new rollback marker and records the injected active-work memory.
Developer memory injection is item-level on current Codex hosts and may not add a
host-visible turn during the immediate post-inject read; Throughline therefore
uses the `thread/inject_items` response shape to decide whether a turn-count
increase should be expected.
`doctor --codex` also reports this context-refresh readiness explicitly:
rollback source, inject memory source, the L1/L2/L3 memory contract, current
L1/L2/L3 counts, the heuristic reduction estimate when rollout text is
available, and the host primitive audit status as diagnostic context. L3 is
reported as references-only; L3 bodies and tool payloads are not injected.

Codex trim dry-run reports a context reduction estimate when rollout text is
available: rollback-candidate estimated tokens, injected-memory estimated
tokens, and net estimated reduction. This is a `chars / 4` heuristic from the
rollout text, not an exact host tokenizer measurement. If rollback candidate
turns are `0`, there is no current trim saving under the active keep-recent
setting.

Claude-side rewind UI itself is not driven by Throughline. In VS Code, the
auto-handoff flow is `/clear` → new session → automatic injection of curated
memory at the session's first user prompt. Claude Desktop requires `/tl`
before `/clear`.
Throughline does not invoke `/rewind` or any Claude Code internal command.

Codex-primary setup has an installed Stop hook after global
`throughline install`. In real sessions, verify capture rather than assuming it:
`doctor --codex` compares the current Codex thread with the latest captured DB
session, and makes any missing Throughline DB advance visible. A Codex VSCode
session that was already open before hook shape changes may not be a clean
natural Stop smoke; use a newly started session or `codex exec` smoke for that
check. A newly started VSCode-origin Codex session has been verified with
matching `current Codex thread` and `latest DB session` in `doctor --codex`.
The following commands are the explicit diagnostic, resume, smoke, and
guarded trim surfaces:

```bash
throughline doctor --trim --host claude
throughline doctor --trim --host codex
throughline doctor --codex
throughline codex-capture --codex-thread-id <id> --json
throughline codex-summarize --session codex:<id> --json
throughline codex-resume --session codex:<id> --format handoff
throughline codex-handoff-start --session codex:<id>
throughline codex-handoff-start --session codex:<id> --print-prompt
throughline codex-handoff-smoke --session codex:<id> --json
throughline codex-handoff-model-smoke --session codex:<id> --dry-run --json
# optional model smoke; uses codex exec --ephemeral --sandbox read-only:
# THROUGHLINE_EXPERIMENTAL_CODEX_HANDOFF_MODEL_SMOKE=1 throughline codex-handoff-model-smoke --session codex:<id> --json
printf '**Next move**: continue the current Codex task\n' \
  | throughline codex-resume --session codex:<id> --memo-stdin
printf '**Next move**: continue the current implementation\n' \
  | throughline trim --dry-run --host claude --memo-stdin
throughline codex-threads --json --limit 5
throughline trim --dry-run --host codex --codex-thread-id <id>
throughline trim --dry-run --host codex --codex-thread-id <id> --preview-max-chars 4000
throughline trim --preflight --host codex --codex-thread-id <id>
CODEX_THREAD_ID=<id> throughline trim --preflight --host codex
throughline trim --execute --host codex --all
# read-only app-server process restart smoke; not full VS Code restart-safe proof:
# THROUGHLINE_EXPERIMENTAL_CODEX_RESTORE_SMOKE=1 throughline codex-restore-smoke --codex-thread-id <id> --json
# read-only local restore source inventory; not full VS Code restart-safe proof:
# throughline codex-restore-source-audit --codex-thread-id <id> --json
# manual two-phase VS Code reload/reconnect smoke:
# THROUGHLINE_EXPERIMENTAL_CODEX_VSCODE_RESTORE_SMOKE=1 throughline codex-vscode-restore-smoke --prepare --codex-thread-id <id> --json
# after reloading/reconnecting VS Code and sending the printed prompt:
# throughline codex-vscode-restore-smoke --verify --codex-thread-id <id> --marker <marker> --prepared-at <iso> --after-vscode-restart --json
# explicit current-thread trim:
throughline trim --execute --host codex --all --codex-thread-id <id>
```

For Codex trim, the default memory session is the current Codex thread:
`codex:<CODEX_THREAD_ID>` / `codex:<THROUGHLINE_CODEX_THREAD_ID>`. Throughline
does not fall back to the latest project session for Codex injection, because
that can mix Claude-side memory into a Codex rollback. Pass `--session` only
when deliberately injecting a different captured session.

That current-work framing matters: the original `/tl` design learned that L1/L2
memory alone can read like past logs rather than "the work in progress". The
memo is one strong signal, but the broader mechanism is explicit structure:
recent L2 is labeled as an active work thread, older hypotheses may be
superseded by later entries, and the continuation instruction appears at the
top and bottom of the injected memory.

For Codex-primary sessions, `throughline codex-capture --codex-thread-id <id>`
stores active rollout turns under `codex:<thread_id>`, and `throughline
codex-summarize --session codex:<thread_id>` can write older captured L2 turns
to L1 with the Codex CLI backend. `throughline codex-resume --session
codex:<thread_id>` renders that memory as an active-work context. `--format
handoff` renders a shorter prompt for starting a new Codex thread without
mutating the old one; it caps recent L2 entries, long body text, and detail
references while pointing back to the full `codex-resume` context. `--format
item-json` returns a Codex developer-message item for hosts that accept
structured item injection; it is a rendering surface only and does not mutate
the Codex thread by itself. `--memo-stdin` prepends an explicit Codex-primary
current-work memo to that rendered context; this is a Codex-side opt-in for
"what was I about to do next" signal, independent from the Claude `/tl` baton.
`throughline codex-visibility-smoke` is the experimental mutation check for
that rendered memory: it injects the active-work developer message and starts a
marker-check model turn through the Codex app-server, so it requires the
`THROUGHLINE_EXPERIMENTAL_CODEX_MODEL_VISIBLE_SMOKE=1` opt-in. In local real-host
smoke testing, the marker appeared in `item/agentMessage/delta`; use
`--resume-after-inject` to verify injected memory still survives a second
`thread/resume` before `turn/start`, and use `--request-timeout-ms` /
`--timeout-ms` when the model turn may take longer than the default wait.
`throughline codex-restore-smoke` is the read-only restart diagnostic for the
same boundary: it starts fresh Codex app-server processes and compares
`thread/read` / `thread/resume` / paginated `thread/turns/list` turn counts with
the rollout active turn count. Its proof scope is
`app_server_process_restart_only`; even a passing result is not VS Code
restart-safe proof for rollback / inject. With `--inspect-risky-rollout`, it can
inspect a risky rollout read-only; if retained rollback text appears in
app-server responses, the status becomes `app-server-restore-text-retained`
when it appears in blocking candidates such as direct turn text or
`replacement_history`, or `app-server-restore-text-quoted` when it appears only
inside quoted/tool-output fields such as `aggregatedOutput`. The text-match
report includes sample JSON paths, location kinds, risk classes, and
`blocking-candidates` so quoted old output is not confused with resurrected user
message fields.
`throughline codex-restore-source-audit` is the local inventory companion: it
checks the Codex rollout, `session_index.jsonl`, `state_*.sqlite`, and VS Code
globalStorage / workspaceStorage candidates, VS Code `settings.json`, and VS
Code logs for the chosen thread id and retained rollback text. SQLite-backed VS
Code storage candidates such as `.vscdb`, `.sqlite`, `.sqlite3`, and `.db` are
opened read-only and summarized by table / column / needle matches. It also
scans installed OpenAI/Codex VS Code extension bundles for restore-path signals
such as `thread/read`, `thread/resume`, `thread/turns/list`, reconnect
`needs_resume`, persisted webview atoms, follow-up queue signals, and explicit
rollback non-resurrection projection candidates such as `replacement_history`
filter / tombstone paths. A match here is static evidence only; current tested storage roots can still report
`VS Code storage matches: 0` for the selected thread and retained rollback text.
VS Code log matches are also classified into thread-id hits, retained rollback
text hits, patch-apply failures, thread stream broadcasts, and
`replacement_history` signals so incidental log mentions can be separated from
restore-path evidence.
Its proof scope is `local_restore_source_inventory_only`; it can narrow the
restore-source hypothesis, but it still does not prove VS Code restart safety.
These VS Code scans are diagnostics only. The product repair path remains the
host-agnostic same-thread contract reported by `codex-host-primitive-audit`, not
a VS Code-only implementation path.
`throughline codex-vscode-restore-smoke` is the manual full-boundary protocol:
`--prepare` injects a hidden active-work developer-memory marker, then VS Code
must be reloaded or reconnected and asked a prompt that does not contain the
marker. `--verify` scans the rollout for a marker answer after the prepare
timestamp and rejects the proof if the marker leaked through the user prompt.
Only a marker-free smoke prompt followed by an assistant answer whose trimmed
text exactly equals the marker, plus `--after-vscode-restart`, is treated as
`restartSafe: true`; prepare remains an explicit experiment gated by
`THROUGHLINE_EXPERIMENTAL_CODEX_VSCODE_RESTORE_SMOKE=1`. A real VS Code
reload/reconnect run has passed this marker proof, showing hidden developer
memory can remain model-visible after reconnect. That is not the same as
proving rollback-targeted user turns cannot resurrect, so rollback-specific
smokes remain the stronger diagnostic boundary.
`throughline codex-vscode-rollback-smoke --verify --after-vscode-restart` is
the read-only verifier for that next proof: it requires a rollback event,
rolled-back user text, a later user turn, and `restoreSafety: ok` before it
will report `restartSafe: true`.
`throughline codex-rollback-model-visible-smoke` is a stricter controlled
experiment for the current thread: `--prepare` creates a unique user marker and
rolls that turn back, while `--verify` later starts a model turn that contains
only the marker prefix, not the full marker. It reports `reproduced` only if the
model returns the hidden full marker. This mutates the thread and is gated by
`THROUGHLINE_EXPERIMENTAL_CODEX_ROLLBACK_MODEL_VISIBLE_SMOKE=1`. Use
`--marker-file <path>` for live runs so the full marker is stored locally instead
of being printed into the same conversation being tested. Verify output reports
`rolledBackMarkerModelVisible` separately from `restartSafe`. In a controlled
2026-05-08 current-thread run, both the immediate fresh app-server verify and
the post VS Code reload/reconnect verify returned `not-reproduced` with no full
marker in the prompt or observed assistant output.

A 2026-05-07 incident-shaped live rollback run produced useful risk evidence:
`thread_rolled_back` and injected active-work memory were recorded in the
rollout, but rollback-targeted user text remained in
`compacted.replacement_history`, and the verifier later observed rolled-back
user text reappearing in rollout/app-server diagnostics (`restoreSafety:
risk`). A later risky restore inspection found those retained matches only
inside `aggregatedOutput`, so this is not yet proof that the text is sent as a
fresh user message or model-visible input. Because the controlled reproduction
smoke stayed clean across app-server restart and VS Code reload/reconnect,
Throughline no longer blocks Codex trim solely on this diagnostic risk.

For Codex, fresh-thread handoff remains an explicit continuation path in trim
plans and trim diagnostics, but it is not a replacement for current-thread
trim. The guided entrypoint is
`throughline codex-handoff-start --session codex:<thread-id>`; it shows the
structural smoke, model-smoke dry-run boundary, handoff render command, optional
live model smoke, and can include the prompt with `--print-prompt`. With
`--memo-stdin`, it also propagates `--memo-stdin` into the replay commands and
reminds you to pipe the same memo when using them separately. Add `--execute`
to create a new Codex app-server thread, inject the handoff memory as a
developer item, and open it with `--open-host auto|desktop|vscode|cli|none`. `auto`
opens the new task in Codex Desktop when invoked there, while preserving the
existing VS Code and CLI routes. The result reports both the requested and
resolved host. The installed `$throughline` skill passes the current Codex
surface explicitly so a persistent shell or PTY cannot redirect the handoff.
On Windows, the Desktop handoff selects the executable used by the running Codex Desktop.
This avoids config read errors from a different version on PATH, and the result shows the chosen executable.
Start Desktop first. If no executable is found, or Desktops running different executables are found,
it stops with a reason. An explicit `--codex-app-server-bin` takes priority.
The
individual commands remain available: validate the fresh-thread handoff with
`throughline codex-handoff-smoke --session codex:<thread-id>`, optionally audit
the model-smoke boundary with
`throughline codex-handoff-model-smoke --session codex:<thread-id> --dry-run --json`,
render it with `throughline codex-resume --session codex:<thread-id> --format handoff`,
then start a new Codex thread with that context. This does not mutate the current
thread. `trim --execute --host codex` is the current-thread mutation path and
still requires explicit execution, injectable Throughline DB memory, and
explicit Codex thread identity.
Human-readable dry-run output truncates the inline memory preview for scanability;
the full text remains in `--json` as `memoryPreview.text`, and for Codex the
fresh-thread continuation can be guided with `codex-handoff-start` or rendered
directly with the `codex-resume` command shown in the fresh-thread continuation path.

</details>

---

## Multi-session token monitor

Run:

```bash
throughline monitor            # all active sessions in the current project
throughline monitor --all      # every project, every session
throughline monitor --session <id-prefix>
```

Example output:

```
[Throughline] 1 セッション
▶ Throughline       Claude 2ed5039c just now ██░░░░░░░░  205.1k /   1.0M  claude-opus-4-6
  Throughline       Codex  019e085c just now ██████░░░░  151.9k / 258.4k  gpt-5.5
```

- **Claude token counts are accurate.** Read straight from the latest
  `message.usage` field in the session transcript JSONL, which is what
  Anthropic's API actually reported
  (`input_tokens + cache_creation_input_tokens + cache_read_input_tokens`).
  No `length / 4` approximation.
- **Codex token counts use the rollout `token_count` event when present.** The
  monitor discovers live Codex rollouts directly from
  `~/.codex/sessions/**/rollout-*.jsonl`, so a current Codex session can appear
  even before the Codex Stop hook writes `codex:<thread_id>` monitor state.
  While the monitor is running it reads the live rollout every tick and prefers
  the latest verified `token_count` sample. During an open Codex turn, the
  monitor overlays transient `output_tokens` on top of `input_tokens`; when
  `task_complete` arrives it drops back to verified `input_tokens` only. If a
  Codex rollout has no token-count event, Throughline can show an explicit
  estimate with `estimated: true` and the monitor marks it with `est`; it is not
  presented as exact usage.
- **Codex auto-refresh is disabled.** The Codex `UserPromptSubmit` and
  `PostToolUse` hooks capture rollout memory and write monitor state, but they
  do not inject `$throughline` instructions. The Codex Stop hook also captures
  DB memory, writes monitor state, and stays quiet instead of sending rollback +
  injection above a threshold.
- **1M-context detection** is automatic. It checks the `[1m]` suffix in the
  transcript, falls back to string matching on `1M context`, and finally
  promotes to 1M if observed usage exceeds 200k.
- **Multi-session view.** Each Claude Code or Codex session writes its own
  state file (`~/.throughline/state/<session_id>.json`), and active Codex
  rollouts are discovered directly from the Codex session directory. Codex
  session ids are stored as `codex:<thread_id>` in JSON state, while the display
  shows the raw first 8 thread-id characters (for example `019e085c`) to avoid
  the ambiguous `codex:01` prefix slice. The monitor scans every second and
  displays one row per live session, sorted by last activity. The most recent
  one is highlighted with `▶`.
- **Stale hiding.** Sessions that haven't been touched in 15 minutes drop out of
  the default view; files older than 24 hours are deleted entirely. This is the
  only time threshold in the system and is used solely for display hygiene — no
  memory decisions are made from it.
- **Line-wrap safe.** Each line is truncated to `process.stdout.columns - 1`
  before drawing, preserving ANSI color codes. The redraw cursor math cannot
  desync on narrow terminals.
- **Resize resilient via OSC 18t.** Windows ConPTY + VS Code task terminals
  freeze `process.stdout.columns` at the PTY's initial size and never
  propagate panel resizes into Node, so polling or `resize` events can't
  catch them. Throughline queries the terminal itself with the CSI `18 t`
  escape (`\x1b[18t`) every tick, parses the `\x1b[8;rows;cols t` reply off
  stdin in raw mode, and uses the real current width for truncation. On
  terminals that don't answer the query, the renderer falls back to
  `process.stdout.columns → env.COLUMNS → 80`. When the width changes the
  viewport is cleared in full (`\x1b[2J\x1b[3J\x1b[H`) before the next
  frame so the previous, wrongly-sized frame can't stack beneath it.
- **Per-row "last updated" stamp.** Each session row carries an 8-cell
  `just now` / `24m ago` stamp right after the session id, placed before the
  bar so narrow terminals don't truncate it. It follows the newest state,
  transcript, or Codex rollout mtime, so active sessions stay visible and the
  stamp can move before the next Stop hook completes. When you need more detail,
  `throughline doctor --session <id-prefix>` compares the state file against
  the actual transcript JSONL and flags drift, idle time, and
  `/clear`-induced transcript path staleness.
- **Live usage first, state snapshot as fallback.** When the Stop hook finishes
  a turn it persists the latest `tokens / model / contextWindowSize` back into
  the state file. The monitor now prefers live Claude transcript / Codex rollout
  reads and uses the snapshot only when the live file cannot provide usage, so
  the display no longer waits for Stop to update.
- **Host-aware state.** Missing `host` means an older Claude state file.
  Codex states use `host: "codex"`, keep `transcriptPath: null`, and store the
  Codex rollout path separately as `rolloutPath` so the Claude transcript parser
  is never pointed at a Codex rollout.
- **Non-blocking Claude Stop hook.** The Claude Stop hook is registered with
  `"async": true` so `throughline process-turn` runs in the background and
  does not delay Claude's reply from reaching you. L1 summarization can run
  the host's own CLI; this subprocess may take seconds
  to tens of seconds. L1 is pulled when older context is needed.
  `throughline install` replaces each managed Claude hook in place with the current definition (an older synchronous Stop hook becomes async) and removes retired Throughline commands; other tools' hooks are left alone.

### VS Code auto-start (automatic)

After `throughline install`, the current VS Code / Cursor / VSCodium project
gets `.vscode/tasks.json` provisioned immediately when VS Code environment
variables are present. Any other VS Code project you work in also gets the file
on the first session event. The file configures `runOn: folderOpen` so the
monitor appears in a dedicated terminal panel the next time you open that
folder.

**How it works.** `ensureMonitorTaskFile` is called from `throughline install`
and from **all three Claude hooks (SessionStart, UserPromptSubmit, Stop)**. Whichever
one fires first in your environment creates the file; the rest are idempotent
no-ops. Once per project it inspects `.vscode/tasks.json`:

- **No file yet** → creates one with a single `Throughline Monitor` task, and
  emits a one-time `<system-reminder>` to stdout so Claude tells you a
  **Developer: Reload Window** is needed to activate the `folderOpen` task once.
- **Plain JSON with other tasks** → appends the monitor task, preserves your
  existing entries, `version`, and indentation (same notice fires once).
- **JSONC (comments or trailing commas)** → does not touch the file. Prints a
  one-time notice to stderr asking you to paste the snippet below.
- **Already contains a Throughline Monitor task** → does nothing (idempotent;
  this is the common path on every subsequent turn; notice is silent).

For Codex-primary projects, hook stdout is not always surfaced in the chat.
`throughline doctor --codex` therefore reports the VS Code monitor task status,
its `runOn` value, and the same Reload Window note in a visible diagnostic.

The generated task uses `type: 'shell'` with the absolute path to Node and
`bin/throughline.mjs`. VS Code wraps shell tasks in a PTY (xterm.js) so the
monitor sees `isTTY=true`, real `columns`, and resize events. Windows `.cmd`
shims and missing PATH entries cannot break it because the command is already
an absolute Node binary path.

**Opt out:** set `THROUGHLINE_NO_VSCODE=1` in the environment used by Claude
Code. Delete `.vscode/tasks.json` (or just the monitor entry) if you want to
stop auto-start for a project that already has one.

**Manual snippet for JSONC tasks.json files.** If Throughline refused to edit
your `tasks.json` because it contains comments or trailing commas, add this
entry to the `tasks` array yourself:

```jsonc
{
  "label": "Throughline Monitor",
  "type": "shell",
  "command": "throughline monitor",
  "isBackground": true,
  "presentation": {
    "reveal": "always",
    "panel": "dedicated",
    "group": "throughline",
    "close": false,
    "echo": false,
    "focus": false,
    "showReuseMessage": false,
    "clear": true
  },
  "runOptions": { "runOn": "folderOpen" },
  "problemMatcher": []
}
```

---

## Environment variables

| Variable | Effect | Accepted values |
| --- | --- | --- |
| `THROUGHLINE_HOME` | Data root for the database, state and logs | An absolute directory (default `~/.throughline`) |
| `CLAUDE_CONFIG_DIR` | Claude Code config directory used by `install`, `uninstall`, `doctor` and transcript lookup | A directory (default `~/.claude`) |
| `CODEX_HOME` | Codex home used by `install`, `uninstall`, `doctor`, `harness-entries` and rollout lookup | A directory (default `~/.codex`) |
| `THROUGHLINE_DISABLE_AUTO_HANDOFF` | Turns off the Claude `/clear` auto path (explicit `/tl` batons still work) | `1` (off), `0` (on) |
| `THROUGHLINE_AUTO_HANDOFF_OPEN` | Opens a Claude successor in Claude Desktop | `origin`, `desktop`, `off` (default `off`) |
| `THROUGHLINE_AUTO_HANDOFF_REMOTE_CONTROL` | Forces Remote Control on or off for a Claude successor | `on`, `off` |
| `THROUGHLINE_AUTO_HANDOFF_WAKE` | Stops waking a stopped Claude successor | `off`, `on` (default `on`) |
| `THROUGHLINE_L1_MODEL`, `THROUGHLINE_L1_EFFORT`, `THROUGHLINE_L1_RATIO` | Model, reasoning effort and size ratio (`0 < r <= 1`) of the L1 summarizer; an invalid ratio is an error | See [ADR 0015](docs/adr/0015-l1-summarizer-model-effort-ratio.md) |
| `THROUGHLINE_CODEX_CLI_BIN` | Codex CLI used by the L1 summarizer; blank means the default | A path |
| `THROUGHLINE_CODEX_APP_SERVER_BIN` | Codex binary used by the Codex diagnostic smoke commands; blank means `codex` | A path |

Values are trimmed and case-insensitive. A switch that is set to anything else is ignored and reported in `<THROUGHLINE_HOME>/logs/hook-failures.log` (default `~/.throughline/logs/hook-failures.log`) and on stderr as `ENV_SWITCH_INVALID`; a hook never fails because of it.

## Commands

The published version is shown by the npm badge at the top, the development version is in `package.json`, and per-version changes are in [CHANGELOG.md](CHANGELOG.md). Throughline supports Claude Code, Codex,
Grok, Cursor, and Antigravity CLI as documented above. The versioned, read-only
`handoff-context` boundary opens only an existing database and leaves baton
state, session ownership, and memory rows unchanged. Factory diagnostics,
Observer, runtime-error, capture, and normal handoff behavior remain available
under the same explicit-failure and local-only contracts.

Normal handoffs announce inherited continuity once in the first response and
explicitly forbid repeating that line in later responses. A project-bound
launcher may pass `--disclosure silent` for an embedded product that keeps
continuity metadata out of its chat. A supplement may also set
`handoffDisclosure` to `silent`. Legacy Throughline disclosure lines
in assistant memory are omitted from the next handoff; user quotations and the
actual reply body remain intact.

| Command                                        | What it does                                                 |
| ---------------------------------------------- | ------------------------------------------------------------ |
| `throughline install`                          | Register Claude user hooks/slash commands, the global Codex UserPromptSubmit/PostToolUse/Stop/PreCompact(auto) hooks, the global `$throughline` Codex skill, `~/.grok/hooks/throughline.json`, `~/.cursor/hooks.json`, `~/.gemini/config/hooks.json` (Antigravity CLI), and the current VS Code monitor task when applicable |
| `throughline install --project`                | Register Claude hooks/slash commands in this repo only       |
| `throughline install --own-files`              | Place only the slash commands and the `$throughline` Codex skill, for a host that writes the shared hook files itself from `throughline harness-entries --json` (ADR 0074) |
| `throughline self-update [--json]`             | Update the official npm package, verify that public PATH resolves to that new CLI/version, reapply product-owned integrations, migrate an existing database, and verify public diagnostics in one call |
| `throughline uninstall`                        | Remove Throughline-managed hooks (Claude, Codex, Grok, Cursor, Antigravity CLI), the slash commands, and the `$throughline` Codex skill |
| `throughline monitor [--all] [--session <id>]` | Run the multi-session token monitor                          |
| `throughline monitor --diag`                   | Dump TTY/columns/env diagnostics (for debugging monitor render bugs) |
| `throughline detail [<date>T]<time>`           | Retrieve L2 body text and L3 tool I/O for a turn (see below). An Antigravity tool output above 50,000 characters is shortened; `--full` prints it whole |
| `throughline antigravity-capture --session <id> --json` | Store the missing turns and tool rows of a recorded Antigravity conversation from its log |
| `throughline recall --l2\|--l1 --session <id> --before <ISO> ...` | Pull older memory referenced by the injection's guidance section (read-only; the exact command is baked into each injection) |
| `throughline caveat-context --session <id> --project <root> --json` | Return three completed dialogue turns and available Thinking for Caveat, without tool logs; `--host claude\|codex --transcript <path>` checks freshness |
| `throughline room-context --json`              | Record a room turn from JSON stdin and return the latest three turns through that message as `throughline.room_context.v1` |
| `throughline observer-check --json` | Batch check of completed sources from JSON stdin; see the schema and limits below |
| `throughline observer-read --project <absolute-directory> [--wire v2] --json` | Read one completed-turn Observer page through the JSON-only public boundary; `--wire v2` returns full bodies, the real harness, and how each turn started |
| `throughline observer-wait --project <absolute-directory> --after-cursor <opaque> [--timeout-seconds 3600] --json` | Wait up to 3600 seconds for a completed-turn Observer cursor change |
| `throughline doctor`                           | Check Node version, hook registration, DB writability, PATH  |
| `throughline doctor --session <id-prefix>`     | Diagnose a specific session — detect state/transcript drift, idle vs. stuck |
| `throughline doctor --trim --host claude\|codex` | Diagnose trim host boundaries, manual procedure, and Codex host primitive blockage |
| `throughline doctor --codex`                   | Diagnose Codex primary entry state, captured DB sessions, context-refresh memory contract, new-thread handoff readiness, safe continuation status, and host primitive audit |
| `throughline factory-diagnostics --json`       | Versioned read-only native factory readiness JSON for database schema/migration, connector hooks, and representative capture/restore/handoff; does not emit bodies, secrets, absolute paths, or raw state |
| `throughline harness-entries --json`           | Print the native hook entries and settings `install` writes into each harness (`bellteam.harness-entries.v1`), for a host that is the one writer of shared CLI files. Writes nothing ([ADR 0074](docs/adr/0074-harness-entries-contract.md)) |
| `throughline storage locate --json`            | Print `throughline.storage_locations.v1`: the data, app-state and app-config roots, from `THROUGHLINE_HOME` or the defaults. Reads and creates nothing ([ADR 0073](docs/adr/0073-storage-location-and-export-contract.md)) |
| `throughline storage export --to <dir> --json` | Write a consistent copy of all storage into a missing or empty `<dir>`, laid out as a `THROUGHLINE_HOME`, and print `throughline.storage_export.v1` |
| `throughline migrate --json`                   | Migrate only an existing Throughline database to the current schema and emit a versioned bounded result; a missing database is not created, while future schemas and migration failures exit non-zero |
| `throughline runtime-errors enable --json`     | Enable product-owned local runtime error collection in Throughline's own config; default is disabled |
| `throughline runtime-errors disable --json`    | Disable product-owned local runtime error collection |
| `throughline runtime-errors snapshot --json`   | Read the bounded product-owned runtime error aggregate; this command performs no network I/O |
| `throughline runtime-errors diagnostics --json` | Read bounded collection/store status without exposing the state path or raw errors |
| `throughline runtime-errors ack <cursor> --json` | Explicitly acknowledge records through a monotonic cursor; unacknowledged records are never compacted |
| `throughline runtime-errors resolve <fingerprint> [--expected-cursor <high_watermark>] --json` | Explicitly resolve an aggregate; optionally require the snapshot store cursor to remain unchanged under the resolution lock. A stale cursor exits non-zero without modifying records. New occurrences reopen the aggregate |
| `throughline runtime-errors reopen <fingerprint> --json` | Explicitly reopen a resolved aggregate without fabricating a new occurrence |
| `throughline runtime-errors compact --json`    | Remove only acknowledged, resolved aggregates after retention; open or unacknowledged records remain |
| `throughline runtime-errors report-enable --credential-file <path> --json` | Opt in to sending aggregates to the receiver named in that credential file; sending is disabled by default |
| `throughline runtime-errors report-disable --json` | Stop sending aggregates |
| `throughline runtime-errors report --json`     | Send unacknowledged aggregates once now (or an empty report when the receiver has not seen this version yet); exits 0 only for `sent` or `nothing_pending` |
| `throughline runtime-errors report-status --json` | Read the last attempt time and fixed result code without exposing the receiver, credential, or paths |
| `throughline handoff-preview --session <id>`   | Print a Codex-facing `throughline_handoff` JSON projection    |
| `throughline handoff-context (--session <id> \| --project <path>) --json` | Print the SessionStart inheritance context without moving memory rows. Project mode selects the newest captured session with dialogue, supports `--disclosure silent`, and returns `empty` when no dialogue exists. Session mode may add a project-bound supplement inside the same 9,500-character budget |
| `throughline turn-ingest --json` | Store completed turns from a host without hooks (BellTeam `gemini-web`). See the [wire contract](docs/architecture/turn-ingest.md) |
| `throughline captured --host <antigravity\|codex> --session <id> --json` | Read-only: is everything in the host's own log stored? (see [Capture check](#capture-check)) |
| `throughline latest-session --project <absolute-path> --json` | Read the latest session id strictly scoped to one project; opens the existing database read-only and returns `empty` when the project has no captured session |
| `throughline grok-continue --session <id>` | Spawn a person-facing Grok seat whose first user text is the handoff-context body. cwd is the source session `project_path`. Does not spawn without ready context. No `--rules`. macOS Terminal only |
| `throughline codex-capture --codex-thread-id <id>` | Capture active Codex rollout turns into a `codex:<thread_id>` DB session |
| `throughline codex-summarize --session codex:<id>` | Summarize captured Codex L2 into L1 with the Codex CLI backend |
| `throughline codex-resume --session codex:<id>` | Render Codex active-work context from a captured Codex session |
| `throughline codex-resume --session codex:<id> --format handoff` | Render a concise fresh-thread handoff prompt without mutating the current thread |
| `throughline codex-handoff-start --session codex:<id>` | Guided start plan for moving handoff memory into a new Codex thread; add `--execute` to create the thread through app-server, inject developer memory, and open it with `--open-host auto\|desktop\|vscode\|cli\|none`; output includes requested and resolved host, and the installed `$throughline` skill passes the current Codex surface explicitly; use `--print-prompt` to include the prompt and `--memo-stdin` to carry a current-work memo |
| `throughline codex-handoff-smoke --session codex:<id>` | Read-only validation that the fresh-thread handoff prompt is pasteable before starting a new thread |
| `throughline codex-handoff-model-smoke --session codex:<id>` | Experimental marker smoke for the handoff prompt. `--dry-run` checks readiness / command boundary without starting Codex exec; `--memo-stdin` carries a current-work memo; live `codex exec --ephemeral --sandbox read-only` requires explicit env opt-in |
| `throughline codex-visibility-smoke --session codex:<id>` | Experimental Codex app-server marker smoke; injects memory and starts a model turn |
| `throughline codex-restore-smoke --codex-thread-id <id>` | Experimental read-only app-server restart restore smoke; `--inspect-risky-rollout` classifies retained rollback text as blocking retained text or quoted/tool-output text; does not prove VS Code restart safety |
| `throughline codex-restore-source-audit --codex-thread-id <id>` | Read-only local restore-source inventory, including VS Code projection-candidate facts; does not prove VS Code restart safety |
| `throughline codex-host-primitive-audit`       | Read-only Codex app-server schema audit for same-thread rollback non-resurrection primitives and the host-agnostic repair contract |
| `throughline codex-vscode-restore-smoke --prepare/--verify --codex-thread-id <id>` | Manual VS Code reload/reconnect marker proof protocol |
| `throughline codex-vscode-rollback-smoke --verify --codex-thread-id <id>` | Manual VS Code rollback non-resurrection verifier |
| `throughline codex-threads`                    | List read-only Codex thread id candidates for the current project |
| `throughline trim --dry-run --host codex`      | Preview Codex same-thread context trim memory and host boundary; does not rollback automatically |
| `throughline trim --preflight --host codex`    | Read/resume the explicit Codex thread and preview any app-server-count rollback adjustment without rollback/inject |
| `throughline trim --execute --host codex`      | Explicit diagnostic Codex current-thread rollback + Throughline DB memory inject; bare `$throughline` does not run this automatically |
| `throughline status`                           | Print DB statistics (sessions, skeletons, bodies, details)   |
| `throughline --version`                        | Print the installed version                                  |

On Windows, self-update installs the official release in a private npm prefix and
promotes changed files at the existing public CLI path. It leaves identical native
libraries used by active terminals untouched and rolls back file changes on an I/O
failure. New Claude terminals use a verified runtime outside the npm installation.
A changed legacy native library that is still locked causes an explicit update
failure; the updater never stops a conversation. Recovery backups are kept under
`~/.throughline/recovery/package-updates/`. See
[Windows update recovery](docs/adr/0071-windows-update-with-live-terminals.md).

If your installed version has no `self-update` command, upgrade it
once with `npm install --global throughline@latest`, then run
`throughline self-update`. Later updates use `throughline self-update` alone.

### Product-owned runtime error collection

Collection is off by default. Enable it through Throughline's own CLI:

```bash
throughline runtime-errors enable --json
throughline runtime-errors diagnostics --json
```

The product-owned config is
`$XDG_CONFIG_HOME/throughline/runtime-errors.config.json` on macOS/Linux
(`~/.config/throughline/...` when `XDG_CONFIG_HOME` is unset) and
`%LOCALAPPDATA%\throughline\runtime-errors.config.json` on Windows. The CLI
writes the versioned `throughline.runtime_error_config.v1` shape with private
permissions. `disable --json` changes only this product config. Throughline
does not read dotagents configuration; factory integration consumes the public
`runtime-errors ... --json` contract.

### Sending runtime errors to your own receiver (opt-in)

Throughline never sends anything unless you opt in on that machine. There is no
built-in receiver address. To send the aggregates to a receiver you operate,
place a credential file `{"url": "...", "key_id": "...", "secret": "..."}` that
only you can read, then:

```bash
throughline runtime-errors report-enable --credential-file /absolute/path/credential.json --json
throughline runtime-errors report --json
throughline runtime-errors report-status --json
```

For new Codex hook failures, the existing `message_template` also identifies the
latest occurrence's hook event, expected result, observed failure, and hook response.
It explicitly leaves user impact unknown and labels the observation `diagnostic_only`.
Earlier occurrences keep their original counts and are not characterized by this
latest description. Raw errors, paths, prompts, and session identifiers stay out of
the report; see [ADR 0025](docs/adr/0025-runtime-error-reporting.md).


Once enabled, the Claude and Codex hook entry points start a detached sender at
most once per hour; the hooks do not wait for it. It contacts the receiver when
unacknowledged records exist, or once after the installed version changed (a
report with empty `runtime_errors` and `resolutions`, so the receiver learns the
version; see [ADR 0030](docs/adr/0030-report-installed-version-once.md)). The body carries the public snapshot fields
only (fixed error code, template, count, timestamps, version, resolutions). The
secret is never transmitted: the body is signed with
`HMAC-SHA256(secret, ts + "\n" + SHA-256(body))`, redirects are not followed,
and records are acknowledged only when the receiver answers `200` with
`accepted: true`, the same `report_id`, and a valid
`HMAC-SHA256(secret, report_id + "\n" + received_at)` response signature. The
reporting switch lives in `runtime-errors.report.config.json` next to the
collection config; the credential file is read in place and not copied. On
macOS/Linux the credential file must be owned by you with no group/other
permissions and must not be a symlink. See
[ADR 0025](docs/adr/0025-runtime-error-reporting.md).

To keep the receiver's key off the machine, the credential file may instead be
`{"url": "...", "key_id": "...", "sign_command": ["/absolute/path/to/signer", "arg"], "response_public_key": "<P-256 public key, PEM or base64 SPKI>"}`.
Throughline then sends `Authorization: BugHub-ES256 key_id=..., ts=..., sig=...`: it writes
`ts + "\n" + SHA-256(body)` to a private file, runs the command (no shell) with that file as
standard input, and expects the base64 of a raw 64-byte r||s signature on standard output
(exit 0). Records are acknowledged only when the answer carries `sig_alg: "ES256"` and a
signature over `report_id + "\n" + received_at` that `response_public_key` verifies. A signer
that fails leaves the records pending (`signer_unavailable`). If the signer is ssh,
close its other routes: `-F none -o IdentityAgent=none -o IdentitiesOnly=yes -o BatchMode=yes
-o StrictHostKeyChecking=yes -o UserKnownHostsFile=<pinned> -i <the one key>`. See
[ADR 0076](docs/adr/0076-bughub-es256-report-signing.md).

### Remote Claude seats

Remote launchers can forward completed Claude transcript deltas without copying
the transcript into execution or writing the local-seat memory database:

```bash
throughline remote-ingest --json < completed-delta.json
throughline remote-ingest --fork --json < completed-fork-delta.json
throughline remote-handoff-context --bot bot-example --json
```

The input contains `botId`, `sessionName`, native 32-hex `launchId`,
`claudeSessionId`, `entries` and `cursor: {claudeSessionId, offset}`. Each entry is
one original complete JSONL line including its original LF/CRLF; offset is the
exclusive original UTF-8 byte offset. The bound native provider must send only
lines through a Claude Stop-confirmed completion, including after reconnect.
Execution waits for native completion before reading an interrupted turn.
A read-only fork seat uses `--fork --json` and adds `sessionKind: "fork"`,
`parentSessionId` and optional `forkId`; the flag and body must agree. Fork
conversations stay readable explicitly but never enter remote handoff memory.
Versions before 0.18.0 reject `--fork` before reading stdin.

Ingestion returns `throughline.remote_ingest.v1` with `status: "ready"` and
`ackedCursor`. Source, L2 conversation and ACK cursor commit together in a
private per-Bot SQLite store under `~/.throughline/remote-transcripts/`.
Identical replay/overlap is idempotent across process restarts and launches.
Gaps return `E_REMOTE_GAP` and `expectedCursor` on stderr; re-read from that
cursor. Conflicting bytes return `E_REMOTE_CONFLICT` without changing memory.
The handoff command returns the existing `throughline.handoff_context.v1`
ready/empty JSON using recent sessions, silent disclosure and the same
9,500-character budget. Different Bots have separate stored conversations.

Raw tool/thinking/system lines are retained; this path does not run L1
summarization, project remote L3 details, or publish Observer completion receipts.
Local hooks and local handoff are unchanged. See the [function and data-flow
contract](docs/architecture/remote-ingest.md) for boundary and recovery details.

### Read-only handoff context for local launchers

Use this boundary when a local launcher needs Throughline memory without
performing a normal handoff:

```bash
throughline handoff-context --session codex:<thread-id> --json
throughline handoff-context --project /absolute/bot/project --json --disclosure silent
throughline handoff-context --project /absolute/bot/project --json --disclosure silent --sessions recent
```

The `throughline.handoff_context.v1` object contains only `schema`, `status`,
`sessionId`, and `context`. With `--project`, Throughline selects the newest
session in that project that has dialogue context; it returns `status: "empty"`
when none exists. `--disclosure silent` removes the Throughline announcement
without adding long-term memory. The context uses the same budget as
SessionStart.

`--project` reads one session by default (`--sessions latest`). Add
`--sessions recent` when the launcher does not merge sessions and each start
creates a new one ([ADR 0034](docs/adr/0034-project-recent-sessions-context.md)).
The newest session is still rendered first, exactly as before, and `sessionId`
still names it. When all of its turns fit and budget remains, earlier sessions
of the same project are appended newest first, whole turns only, under a
separate "past conversations" section that carries each session's time range,
turn count and session id, and that tells the model not to treat the next user
message as a reply to them. Sessions that do not fit are listed (up to five)
with a ready-to-run `throughline recall --l2 --session <id> --before <ISO>
--last <N>` command. The total stays within the same 9,500-character budget.
The JSON object then also carries `sessions`, one entry per session mentioned
in the context:

```json
{
  "sessionId": "0d5f…",
  "role": "past",
  "firstTurnAt": "2026-10-04T10:48:31.870Z",
  "lastTurnAt": "2026-10-04T16:52:33.267Z",
  "turns": 30,
  "includedTurns": 1
}
```

`role` is `current` for the newest session and `past` otherwise;
`includedTurns` is `0` for a session that is only listed. The `context` is
either the default `context` unchanged, or the default `context` followed by
the past-conversations section; the newest session's part never shrinks. A
project with a single session returns the same `context` with or without
`--sessions recent`.
`--sessions` cannot be combined with `--session`.

With `--session`, a launcher may append
`--supplement-file <path>` with a `throughline.handoff_supplement.v1` JSON object:

```json
{
  "schema": "throughline.handoff_supplement.v1",
  "projectPath": "/absolute/bot/project",
  "handoffDisclosure": "silent",
  "sections": [
    { "title": "Long-term memory", "content": "..." },
    { "title": "Relevant knowledge", "content": "..." }
  ]
}
```

`handoffDisclosure` is optional and accepts `visible` (the default) or `silent`.
The supplement is included only when `projectPath` matches the source session
and shares the 9,500-character budget with conversation memory. If the captured
session has no dialogue context yet, a valid project-bound supplement is returned
by itself. The command does not create or migrate a
database, consume a baton, merge sessions, change
`sessions.merged_into`, or reassign L1/L2/L3 rows. AIterm uses this boundary for
its optional cross-harness portable fork; the Observer feed is a separate
completed-turn projection and is not a substitute.

Slash commands (invoked by the user in Claude Code):

| Command       | What it does                                                      |
| ------------- | ----------------------------------------------------------------- |
| `/tl`         | Write a handoff baton that names the predecessor exactly (use before a new chat, restart, or Claude Desktop `/clear`). On Grok, also launches `grok-continue` after a successful baton write |
| `/clear`      | Built-in Claude Code reset. VS Code can auto-inherit through `SessionStart source='clear'`; Claude Desktop requires `/tl` first |
| `/sc-detail <time>` | Retrieve L2 body text and L3 tool I/O for a past turn       |

> Built-in `/clear` does not reach the tested clients' `UserPromptSubmit` hook.
> `/tl` is the deterministic baton path. VS Code `/clear` uses the separate
> `source='clear'` auto path; `THROUGHLINE_DISABLE_AUTO_HANDOFF=1` disables only
> that auto path.

Hook subcommands (invoked by Claude Code, not by humans):
`session-start` (SessionStart), `process-turn` (Stop),
`prompt-submit` (UserPromptSubmit — executes pending handoff and writes `/tl`
batons; Grok `/tl` also launches `grok-continue`).

### Caveat context (read-only)

`throughline caveat-context --session <id> --project <root> --json` returns
`throughline.caveat_context.v1`. `ready` contains exactly the last three completed
user/assistant pairs in their original order, with any captured Thinking for each
turn. User and assistant bodies are bounded to 1,200 characters each; Thinking is
bounded to 1,800 characters per turn. Each turn reports whether its text was
truncated. Tool inputs, tool outputs, hooks, and L1 summaries are never returned.

The reader checks the session's project binding and opens the existing database
read-only. Fewer than three captured pairs returns `incomplete` without bodies;
a missing database or session returns `unavailable`. Pass
`--host claude|codex --transcript <path>` to compare the latest captured pair
with the host's latest completed pair. A mismatch returns `projection_pending`
without bodies. The caller owns any decision to send this private context to an
external model. Claude Thinking is captured when present; current Codex rollout
Reasoning is encrypted, so its readable text is unavailable to this command.

### Room context

`throughline room-context --json` reads one JSON object from stdin with absolute
`projectPath`, `roomId`, `messageId`, `speaker`, and `text`. It records the turn
under that room and returns `throughline.room_context.v1` with the latest three
turns through the specified message, oldest first. The caller supplies only the
conversation text and speaker; tool logs and Bot session details are not copied.
Reusing a message ID with identical content is idempotent. Reusing it with different
content exits with an error. The command owns its SQLite migration and storage;
consumers use only this public JSON interface.

### Batch Observer check (candidate)

`throughline observer-check --json` reads one UTF-8 JSON request from stdin through
EOF and returns one complete JSON result. The [v1 schema](docs/observer-check.schema.json)
and [ownership/cancellation contract](docs/architecture/observer-check.md) describe
this implementation. Confirmation values are independent of observer-read cursors.
Each Codex rollout's check summary (hashes and timestamps only, no bodies) is kept in
`<app-state>/observer-check-rollouts.json` and reused while the rollout's path,
thread id, file stat and the Throughline version are unchanged. An appended rollout
is parsed only past its last completed turn, so a rollout that is still being written
is checked as of the size seen at discovery instead of failing. The file is derived data and is rebuilt if missing,
unreadable or from another version.

Requests use `throughline.observer_check_request.v1` and contain 1..256 ordered
`{id, projectPath, after}` entries. The encoded request is at most 1 MiB; ids are
1..128 UTF-8 bytes, absolute paths 1..4096 bytes, and `after` is null or 1..512
UTF-8 bytes. Unknown fields, duplicate ids and invalid bounds fail the entire
request before source work. Canonical aliases share source work but retain each id.
A consumer starts no process for an empty candidate set and splits larger sets by
both bytes and count.

Results use `throughline.observer_check_result.v1` with `status:complete` and one
entry per input in the same order. `changed` and `unchanged` carry an opaque ASCII
comparison token (at most 512 bytes); `resync_required` and `error` carry null.
An item error adds `E_OBSERVER_CHECK_SOURCE`. A complete result may contain item
failures and still exits 0. Global errors exit 1, leave stdout empty and emit one
fixed schema/status/code error on stderr: `E_OBSERVER_CHECK_ARGS`,
`E_OBSERVER_CHECK_INTERNAL` or `E_OBSERVER_CHECK_CANCELLED`.

Tokens compare completed sources; they are not read cursors or evidence of body
projection, saved replies or UI completion. Pending projects are read first and
excluded from that check request. Adopt the check-time token only after every
read page, reply append and consumer state save succeeds. Keep read cursors on a
check resync; retain old tokens on cancellation or an incomplete response. A
request is one cancellation unit; earlier saved chunks remain committed.
The command performs no DB creation/migration, writes, vendor launch or child CLI.
It observes signals/disconnect/parent loss at asynchronous boundaries; synchronous
source reads and forced termination do not promise immediate cancellation or
finally cleanup. Output pipe failure makes the response unknown and unusable.

### Observer completed-turn feed (development)

`observer-read` and `observer-wait` are JSON-only, read-only CLI boundaries for
the separate Observer product; Throughline does not add an MCP server or grant
Observer access to its DB, WAL, or rollout files. Pass an existing absolute
project directory. The returned `throughline.observer_cursor.v1` cursor is
opaque and bounded: callers may store and return it, but must not decode or
modify it.

`observer-read` returns a completed-only `snapshot`, `delta`,
`thread_switched`, or `host_switched` page. A stale or invalid cursor returns
`resync_required`; a completed source whose DB pair projection is not yet fresh
returns `projection_pending` without bodies. Pagination is bound to the exact
project, after cursor, and fixed through cursor, so a newly completed turn is
collected by the next wait instead of being mixed into an in-progress page.

`--wire v2` is opt-in and leaves the default `throughline.observer_read.v1`
page unchanged. A v2 page has schema `throughline.observer_read.v2`, the same
statuses, cursors, and pagination, and these differences:

- `user` and `assistant` are full bodies; `truncated` is always `false`.
- `host` (top level and per turn) is the harness that ran the turn: `claude`,
  `codex`, `grok`, or `cursor`. v1 keeps reporting Grok and Cursor turns as
  `claude`, because they share the Claude-compatible Stop receipt lane.
- Each turn has `turn_start`: `prompt` when a person or an external delivery
  submitted the turn, `self` when the harness started it on its own, and
  `unknown` when the host left no marker. `self` comes from Claude
  `origin.kind` `task-notification` / `auto-continuation`, Grok
  `synthetic_reason: "task_completed"`, and Cursor's fixed
  `Briefly inform the user about the task result…` query. Codex starts turns
  only on input, so Codex turns are `prompt`. Turns captured before schema v11
  are `unknown`.

Claude completion receipts are filed under the project Claude Code was
launched in (`CLAUDE_PROJECT_DIR`), so a turn that ends after a `cd` into a
subdirectory still appears in the launched project's feed. Hosts that do not
provide it keep using the hook `cwd`.

`observer-wait` returns one of four successful states: `changed`, `timeout`,
`resync_required`, or `ambiguous_parent`. `timeout` preserves the input cursor.
The default and maximum `--timeout-seconds` value is 3600. Claude completion is
derived from Throughline's private Stop receipt; Codex completion is derived
only from that host's rollout `task_complete`. The CLI never recommends DB
polling as a fallback.

### `throughline detail` — for AI, not humans

`throughline detail` is the escape hatch Claude itself uses to pull archived
detail back into the context when an L1 summary isn't enough. The injection
footer explicitly instructs Claude to run this via its Bash tool when a past
turn's tool I/O becomes relevant.

```bash
throughline detail 14:23:05                  # single timestamp
throughline detail 14:23-14:30               # timestamp range
throughline detail --clone <id> [<time>] [--project <path>]   # one BellTeam seat clone's turns
throughline detail 2026-10-04T14:23:05       # a turn on a specific day
```

Without a date, Throughline looks at today first and then walks back one day
at a time to the most recent day that has a turn at that time, because the
`[HH:MM:SS]` stamps in an injected context may refer to a previous day. The
header names the day when it is not today.

Output groups records by `kind`: L2 conversation bodies, then L3 tool input/
output, then system messages (hook output), then images. Records are scoped to
the current project's merge chain so Claude only sees turns from its own
project history.

---

## Capture check

`throughline captured --host <antigravity|codex> --session <host session id> --json` answers whether everything in the host's own log is stored in the database. It re-reads the log with the parser capture uses and compares row by row. It writes nothing.

```json
{"schema":"throughline.captured.v1","host":"codex","session":"<id>","captured":"no","reason":"conversation_behind",
 "turns":{"source":12,"missing":0,"different":1,"uncaptured":0},"uncaptured":{"user_inputs":0,"tool_calls":0},
 "tool_rows":{"source":80,"missing":2},"other_rows_missing":4,"source":{"size":123456,"mtime_ms":1798550000000}}
```

| `captured` | `reason` (first match wins) | Meaning |
| --- | --- | --- |
| `unknown` | `source_missing` | No log for this id, and no `not_applicable` reason holds |
| `unknown` | `source_unreadable` | Read or parse failure, a corrupt row, too large to read, or more than one log for the id |
| `unknown` | `source_changed` | The log changed during the check |
| `unknown` | `store_unavailable` | The database is missing, busy, unreadable, or not at the current schema |
| `not_applicable` | `own_summary_run`, `subagent`, `empty` | The session is not in the database, and the host's data shows it is Throughline's own summary run, a subagent, or has no user text or model work |
| `no` | `not_recorded`, `conversation_behind`, `tool_rows_behind` | Not in the database; a finished turn is missing or differs; or a tool input or output is missing |
| `partial` | `turns_not_captured` | Everything finished is stored, but some turns with user text or tool calls are not stored by capture |
| `yes` | `complete` | Everything in the log is stored: message text and tool inputs identical, tool outputs compared after capture removes terminal control codes and overwritten progress lines (an Antigravity output also counts when the stored one contains it, including the whole text in `steps/<n>/output.txt`) |

`other_rows_missing` counts thinking, image and system rows and never changes the answer. The output holds counts only. Every answer exits 0; invalid arguments exit 1 with `E_CAPTURED_ARGS` on stderr. A consumer that deletes logs should check again immediately before each delete.

Time per call on a Linux server (768 Antigravity and 3,267 Codex recorded conversations): Antigravity median under 0.01 s, largest conversation (208 MB of step outputs) 2.0 s; Codex median 0.05 s, largest log (187 MB) 1.3 s.

## Spotter auditor context (read-only)

`throughline auditor-context` is a **Spotter-only, opt-in read-only
projection** for an auditor. It does not create, migrate, or write the
Throughline database. The caller must name an exact `--session` and `--project`;
the stored session must belong to that project root (or one of its descendants).

It returns only completed L2 user/assistant pairs—never L1 summaries, L3 tool
details, developer messages, or an in-flight Codex turn. Freshness is checked
against the latest completed pair by origin session, turn number, and normalized
SHA-256 hashes. Supply that expectation either explicitly, or derive it from a
Claude JSONL / Codex rollout with `--host claude|codex --transcript`; the two
sources are mutually exclusive. Returned context is bounded by `--recent-turns`
(default 2), `--max-body-chars` (1,200), and `--max-total-chars` (4,000).

The command is JSON-only. `fresh` is the only status that contains pair bodies;
`empty`, `stale`, `session_mismatch`, `unavailable`, and `schema_mismatch`
return no bodies and still exit successfully. Argument and internal errors are
fixed JSON errors on stderr with a non-zero exit. Spotter owns the
decision to opt in and any onward transmission of this local projection;
Throughline only reads and projects it.

```bash
throughline auditor-context --session claude-session-id --project "$PWD" \
  --host claude --transcript "$HOME/.claude/projects/.../session.jsonl" --json
```

---

## Requirements

- **Node.js >= 22.13** (for the stable, flag-free built-in `node:sqlite` module — no native build
  required, no `npm install` of SQLite bindings)
- **Claude Code** with hooks support (`SessionStart`, `Stop`)
- **A signed-in CLI of the host you use** for L1 summaries (without it the raw
  L2 is kept) — no API key
- Works on **Windows, macOS, Linux**

SQLite uses Node’s built-in `node:sqlite`, without an external SQLite binding.
Runtime packages are `aiterm-steer-delivery` for automatic handoff delivery and
optional `node-pty` for the Windows Claude terminal. Versions are defined in
`package.json`.

---

## Data layout

```
~/.throughline/
├── throughline.db          SQLite database (WAL mode)
├── l1-workdir/               Isolated cwd for L1 summarizer subprocesses
└── state/
    └── <session_id>.json     Per-session activity state for the monitor
```

Schema (canonical: `CURRENT_VERSION` in `src/db.mjs`):

- `sessions` — one row per `session_id`, with `project_path` and `merged_into`
- `skeletons` — L1 one-liners, keyed by `(session_id, origin_session_id, turn, role)`
- `bodies` — L2 verbatim text (user + assistant), same key shape. The user row's `turn_start` (`prompt` / `self` / `unknown`, added in v11) records how the turn started; rows captured before v11 are `NULL`
- `details` — L3 records with `kind` column (`tool_input` / `tool_output` / `system` / `image` / `thinking`) and `source_id` for idempotent re-processing
- `handoff_batons` — one row per `project_path`, with `session_id` and `created_at`. Written by the `UserPromptSubmit` hook for `/tl`. A compatibility `/clear` branch remains in the hook, but tested built-in `/clear` commands are not forwarded to it. The next new session consumes and deletes an eligible baton at its **first user prompt**, if it was born within the 1-hour TTL. (v8 dropped the `memo_text` column when memo was retired.)
- `pending_handoffs` — one row per newborn session (`session_id` PK, `project_path`, `source`, `auto_predecessor_id`, `created_at`). Registered by `SessionStart`, consumed exactly once by the session's first `UserPromptSubmit`. Rows belonging to ghost sessions are never consumed and stay behind harmlessly (a few hundred bytes each). Added in v9 (ADR 0014).
- `room_turns` — one row per external room message (`project_path`, `room_id`, `message_id`, `speaker`, `text`); the public `room-context` command reads the latest three messages through the given ID. Added in v10.
- `injection_log` — audit trail of injection events

All memory tables carry an `origin_session_id` so rebonded rows keep their
lineage across a chain of `/tl` handoffs.

---

## Design principle: no fallback code

Throughline deliberately refuses to swallow unexpected errors.
Silent `try { … } catch { /* ignore */ }` blocks hide bugs; instead, hooks throw
and exit with a non-zero status so Claude Code surfaces the failure in `stderr`.

Specifically:

- JSON parse failures → `throw`, not `continue`
- Missing required fields → `throw new Error(...)`, not `exit(0)`
- DB transactions → explicit `BEGIN IMMEDIATE` / `ROLLBACK` / re-throw
- Hook entry points wrap `main()` with a single `.catch` that writes `stderr` and
  exits with code 1

The only tolerated silent paths are:
- JSONL per-line parse tolerance (tail partial writes are part of the format spec)
- State-file corruption recovery (files are idempotently regenerated next turn)

See [`docs/04_public_release_plan.md §0`](docs/04_public_release_plan.md) for the full
rule.

---

## Summarizer recursion defense

L1 summarization spawns the host's own CLI as a subprocess, which may carry the
same hooks. Two defenses stack:

1. **Isolated cwd.** The subprocess runs in `~/.throughline/l1-workdir/`, which
   has no project-local settings (Codex gets the project through `-C`, read-only).
2. **Env var guard.** The child gets `THROUGHLINE_IN_L1_SUMMARIZER=1`; every
   Throughline hook exits at once when it sees it.

See [`src/haiku-summarizer.mjs`](src/haiku-summarizer.mjs) for the implementation.

---

## Troubleshooting

<a id="codex-windows"></a>

### Codex diagnosis and recovery (including Windows)

On Windows with the npm build of Codex, `codex` and PowerShell 7's `pwsh.exe` must be on PATH. Throughline uses the PowerShell launcher generated by npm and passes arguments and standard I/O as UTF-8. macOS and Linux launch the same way as before.

If no record to inherit is found, run `throughline doctor --codex` in the target project. A hook that is registered but not approved does not run, so approve it on Codex's hook approval screen yourself; Throughline's install and update never approve it for you.

On an old version, update with the [update procedure](docs/04_public_release_plan.md#製品単独運用). To recover logs from the unapproved period, fix the target ID and run `throughline codex-capture --codex-thread-id <id> --json`, then confirm that normal turn ends add records. One manual capture is not treated as recovery of automatic recording, and rolling back or injecting into the current task is not part of the recovery.

### Claude Code Desktop `/clear`

Automatic inheritance (the auto path) does not fire for `/clear` in Claude Code Desktop: the client does not send `source="clear"` and also mislabels the SessionEnd `reason` as `"other"`. This is reported upstream in [anthropics/claude-code#76704](https://github.com/anthropics/claude-code/issues/76704). On Desktop, run `/tl` before `/clear` (the baton lasts one hour). The 0.6.0 backfill work means this `/tl` handoff carries complete L2 through the immediately preceding turn. The VS Code extension's `/clear` auto-handoff works normally.

**Monitor says `待機中 — アクティブなセッションがありません`**
No session has touched its state file in the last 15 minutes. Send a message in
Claude Code and the monitor should pick it up within 1 second. If it still does
not, run `throughline doctor`.

**Monitor seems stuck on the same value**
Each session row ends with a `(Nm ago)` stamp. If it keeps growing, the session
is idle — no assistant turn has finished. For a deeper look, run
`throughline doctor --session <id-prefix>` to compare the state file against
the actual transcript JSONL and flag drift, idle time, or `/clear`-induced
transcript path staleness.

**`throughline install` wrote to the wrong settings file**
By default, Throughline installs to `~/.claude/settings.json` (user scope, applies
to all projects). Use `--project` to scope it to the current directory's
`.claude/settings.json` instead.

**Hooks never fire**
Run `throughline doctor` — it checks Node version, hook registration, DB
writability, and PATH resolution. If the binary is not on PATH, reinstall with
`npm install -g throughline`.

The most common cause is **the npm global `bin/` directory is not on PATH**.
This happens when you set `npm config set prefix ~/.npm-global` (the sudoless
recommended setup) but only added the export to `~/.profile`, not `~/.bashrc`.
VSCode's integrated terminal launches an *interactive non-login* bash, which
reads `.bashrc` only — so the export is silently skipped and `throughline` is
not found. Fix:

```bash
# bash: add to ~/.bashrc
if [ -d "$HOME/.npm-global/bin" ] ; then
    PATH="$HOME/.npm-global/bin:$PATH"
fi
```

Then reload the shell (`source ~/.bashrc`) and verify with `which throughline`.

`throughline install` itself prints a warning to stderr if PATH resolution
fails at install time, but if you missed it, run `throughline doctor` again.

**Using Throughline across Windows ↔ WSL2 (or Linux ↔ macOS)**

Two things to know:

1. **The DB lives under `os.homedir()`**, so each environment has its own
   database. `C:\Users\<you>\.throughline\throughline.db` (Windows) and
   `/home/<you>/.throughline/throughline.db` (WSL2) are unrelated. Memory does
   **not** roam. To migrate:
   ```bash
   # From WSL2, copy Windows-side DB into WSL2 home
   cp /mnt/c/Users/<you>/.throughline/throughline.db ~/.throughline/throughline.db
   ```
   Or vice versa. Do this with no Claude Code sessions running so WAL/SHM are
   clean.

2. **WSL2 sees Windows npm shims via `/mnt/c/...AppData/Roaming/npm`**, which
   may be earlier on PATH than your WSL2-native npm-global bin. Symptom:
   `which throughline` returns a `/mnt/c/...` path even though you ran
   `npm install -g throughline` inside WSL2. Fix: ensure
   `~/.npm-global/bin` is **before** the Windows npm path in `PATH` (the
   `.bashrc` snippet above prepends, so it does this naturally).

**`.vscode/tasks.json` should not be committed to git (recommended)**

The `Throughline Monitor` task that gets auto-generated contains absolute
paths specific to your machine (`process.execPath` and the install location
of `throughline.mjs`). For shared repositories, add one of these to
`.gitignore`:

```gitignore
.vscode/tasks.json     # only ignore tasks.json (settings.json etc. stay shared)
.vscode/                # ignore the whole .vscode directory
```

Throughline detects this and prints a one-time recommendation when it first
creates / merges / repairs the file. (You don't have to follow the advice —
Throughline auto-repairs stale absolute paths anyway, so committing is not
catastrophic.)

**Cross-environment `.vscode/tasks.json` errors after switching machines**

If you commit `.vscode/tasks.json` to git and pull it on a different machine
(Windows ↔ WSL2, Linux ↔ macOS, etc.), the `command` and `args` paths inside
were absolutized to the original machine. Throughline auto-detects this:
on the next hook fire it rewrites just the `command` / `args` fields to the
current environment, preserving any `label` / `presentation` customization
you made. You'll see a one-time `Reload Window` notice in Claude Code when
the repair happens.

**`node:sqlite` warning on startup**
Node.js prints `ExperimentalWarning: SQLite is an experimental feature` on stderr.
This is cosmetic — the module is stable enough for production and is used
unchanged here.

**Database got corrupted / want a clean slate**
Delete `~/.throughline/throughline.db` (and the `-shm` / `-wal` companion files)
and `~/.throughline/state/*.json`. A fresh database with the current schema is created on
the next hook fire.

**New session didn't inherit memory from the previous one**
Use `/tl` before the boundary when you need deterministic inheritance. VS Code
`/clear` can also use the `source='clear'` auto path; Claude Desktop cannot, so
it requires `/tl` before `/clear`. Other likely causes are: (a) the previous
session was never recorded (no Stop hook fired — check `throughline status`),
(b) the 1-hour baton TTL expired before the new session opened, (c) the new
session's `project_path` (cwd) differs from the previous one, or (d)
`THROUGHLINE_DISABLE_AUTO_HANDOFF=1` disabled the VS Code auto path. Memory is
still in SQLite — retrieve specific turns with `/sc-detail <time>`.

---

## Development

```bash
git clone https://github.com/kitepon/Throughline.git
cd Throughline
npm link                              # Put `throughline` on PATH (dev only)
throughline install --project         # Register hooks for this repo only
node --test src/turn-processor.test.mjs src/session-merger.test.mjs
```

Run the monitor directly without a global install:

```bash
node src/token-monitor.mjs
```

When any Throughline hook fires for the first time in a folder, it
auto-generates `.vscode/tasks.json` with an absolute path to the monitor
executable for the current machine. The file is **gitignored** because the absolute
path is per-machine. Reload the VS Code window after the first generation to pick up the auto-start task.

---

## Design docs

- [`docs/01_l1_l2_l3_redesign.md`](docs/01_l1_l2_l3_redesign.md) — **core design
  spec** for the L1/L2/L3 differential layer model (schema v4 base + v5 L3
  classification extension). Authoritative for the memory layering rules.
- [`docs/02_clear_auto_handoff_plan.md`](docs/02_clear_auto_handoff_plan.md) —
  current `/clear` and `/tl` handoff contract.
- [`docs/08_codex_dual_support.md`](docs/08_codex_dual_support.md) —
  architecture brief for adding Codex support without replacing the Claude
  Code hook/slash-command path.
- [`docs/09_rollback_context_trim_insight.md`](docs/09_rollback_context_trim_insight.md) —
  design insight for context rollback/trim, including why restored memory must
  be framed as current work rather than passive history.
- [`docs/05_codex_first_roadmap.md`](docs/05_codex_first_roadmap.md) —
  current next-phase TODO plan: Codex primary first, Codex rewind-compatible
  trim next, Claude rewind finalization after that.
- [`docs/04_public_release_plan.md`](docs/04_public_release_plan.md) — public
  release plan, implementation status by version, § 0 fallback rule, and
  remaining tasks.
- [`docs/archive/12_desktop_clear_handoff_plan.md`](docs/archive/12_desktop_clear_handoff_plan.md) —
  historical Claude Desktop measurements, NO-GO decision, and backfill acceptance.
- [`docs/00_overview.md`](docs/00_overview.md) — current/history/evidence map and
  document lifecycle rules.
- [`docs/archive/`](docs/archive/) — completed plans and superseded designs,
  kept only for historical reference.

---

## License

MIT — see [LICENSE](LICENSE).

### Generated files and retention

Diagnostic JSONL/log files keep the current file and one previous `.1` file, each
up to 4 MiB. Ordinary log writes rotate them under a process-safe local lock;
old diagnostic lines expire without changing conversation memory, pending input,
or runtime error aggregates.

Windows self-update removes completed promotion/rollback backups during normal
updates. Recovery failures retain their journal and update lock for repair; an
unknown or in-progress journal is never reclaimed automatically. Grok continuation
removes its private prompt/script after reading the prompt and before starting
Grok. A later continuation also reclaims abandoned launch artifacts older than
24 hours, while preserving unfamiliar files.

Normal Stop state writes run the existing 24-hour expiry check at most once per
hour, so an unopened monitor does not leave retired states behind. Enabled
runtime reporting applies the existing 30-day policy only to acknowledged,
resolved records. Open or unacknowledged errors remain available. Windows
terminal runtime copies created by this version record their owner processes;
ordinary preparation removes older managed copies only after their owners exit.
Older unmanaged copies remain available for deliberate maintenance.
