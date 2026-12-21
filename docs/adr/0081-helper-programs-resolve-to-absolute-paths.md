# ADR 0081: Helper programs resolve to absolute paths; PowerShell text is quoted once; the self-update lock has an exit

日付: 2026-12-22

## Context

The 0.24.2 security audit (Airi, phase 4, main 7a60ff9) found three blocking classes.

- SEC-281 (high): `pwsh.exe`, `claude`, `codex`, `cmd.exe` and `where` were started by bare name. A hook runs in the folder the user opened and Windows searches that folder before PATH, so a same-named file there ran. The shared resolver returned the bare name when PATH had no hit.
- SEC-282 (medium): arguments were put into a PowerShell command string with only `'` doubled. PowerShell also reads U+2018, U+2019, U+201A and U+201B as single-quote characters, so text with one of them could end the string and run as code.
- SEC-283 (medium): `.throughline-update-lock` was never released after an interrupted Windows self-update, so every later `self-update` failed.

## Decision

1. `src/os/resolve-program.mjs` `resolveProgram(name)` returns an absolute path or null. It looks only in absolute PATH entries (empty, `.`, relative and drive-relative entries are skipped) and, for `pwsh.exe` and `cmd.exe` on Windows, in `%ProgramFiles%\PowerShell\7` and `%SystemRoot%\System32`. It never returns a bare name.
2. `portableInvocation` resolves the program and the `pwsh.exe` of a `.ps1` shim through it and throws an ENOENT error when nothing is found. `spawnPortableSync` returns the shape of a failed spawn (`error.code === 'ENOENT'`, `status === null`) and `spawnPortable` a child that emits that `error`, so each feature keeps its own "not available" handling. Every start goes through this funnel: `windows-acl`, `pty-run`, `open-url`, `macos-terminal` and `doctor` (which no longer uses a shell string) were moved onto it. `src/spawn-scan.test.mjs` lists the only files that may import `node:child_process` and checks that injected starters default to the funnel.
3. `src/os/powershell-quote.mjs` `psQuote` doubles all five single-quote characters; `portable-spawn-sync`, `pty-run`, `self-update` and `shell` use it.
4. The self-update lock is taken over when its `owner.json` pid is not running, when it has no valid owner for an hour, or when it is older than a day (a recycled pid cannot keep it). The stale lock is renamed away (atomic, so only one updater wins) and a journal left in `promoting` is rolled back from its saved files before the new update starts. A live owner keeps the "already running" failure.

## State: self-update lock

| state | event | next |
|---|---|---|
| no lock | update | lock + owner.json, run, release in finally |
| lock, owner alive, under a day | update | fail (EEXIST), nothing changed |
| lock, owner pid dead | update | take over, roll back a `promoting` journal, run |
| lock, no valid owner.json, under an hour | update | fail (an updater may still be writing it) |
| lock, no valid owner.json over an hour, or any lock over a day | update | take over |
| interrupted update | none | lock stays; the next update takes it over |

## Consequences

- A program that is on neither an absolute PATH entry nor a known system location is "not available"; a relative `THROUGHLINE_CODEX_CLI_BIN` is not run. The runtime-error report's `sign_command` is the user's own command from an ACL-checked credential file and is out of scope.
- Not run on a real Windows host by the author: the lookup order is Node/libuv behaviour; the Windows CI runner exercises the resolver and the lock.
