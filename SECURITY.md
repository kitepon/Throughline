# Security Policy

## Reporting a vulnerability

Email **contact@kitepon.dev** with the affected version (`throughline --version`), what you observed, and steps to reproduce. Please do not open a public issue for a vulnerability. You will get a reply from the maintainer; fixes ship in the next patch release and are noted in [CHANGELOG.md](CHANGELOG.md).

## Supported versions

Only the latest published release on npm (`throughline`) receives security fixes. Update with `throughline self-update`.

## Security boundary

- Throughline is a local CLI and hook tool. It runs no server and listens on no port.
- Everything it stores stays on your machine: the SQLite database and state files live under `THROUGHLINE_HOME` (default `~/.throughline/`). Conversation text and tool input/output are written there. Two exceptions: the prompt that `throughline grok-continue` hands to Grok is written to a private (0700 folder, 0600 file) temporary folder under the system temp directory until it is read, and handoff prompt, name and wake text are passed to your host CLI (`claude`, `codex`, `grok`) as process arguments, which other accounts on the same machine can list on a default Linux or macOS.
- It sends no telemetry and has no account or login. Its own code opens a network connection in one case only: if you turn on `throughline runtime-errors report-enable` (off by default), it sends fixed error codes and counts, never conversation text, to the receiver named in the credential file you provide. Otherwise the only network use is the package manager (`npm`) when you run `throughline self-update`, and your host CLI's own traffic.
- L1 summaries run through your installed `claude` CLI under your own account, in an isolated directory with no tools and no MCP servers; Throughline does not hold or transmit your credentials.
- `throughline install` edits only the hook and skill files of the hosts you use (Claude Code, Codex, Grok, Cursor, Antigravity CLI) and keeps other tools' existing hooks. `throughline uninstall` removes its entries.
- Anyone who can read your user home can read the stored conversations; protect it as you would your shell history.
