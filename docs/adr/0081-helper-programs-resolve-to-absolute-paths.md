# ADR 0081: Helper programs resolve to absolute paths; PowerShell text is quoted once; the self-update lock has an exit

日付: 2026-12-22

## Context

The 0.24.2 security audit (Airi, phase 4, main 7a60ff9) found three blocking classes.

- SEC-281 (high): `pwsh.exe`, `claude`, `codex`, `cmd.exe` and `where` were started by bare name. A hook runs in the folder the user opened and Windows searches that folder before PATH, so a same-named file there ran. The shared resolver returned the bare name when PATH had no hit.
- SEC-282 (medium): arguments were put into a PowerShell command string with only `'` doubled. PowerShell also reads U+2018, U+2019, U+201A and U+201B as single-quote characters, so text with one of them could end the string and run as code.
- SEC-283 (medium): `.throughline-update-lock` was never released after an interrupted Windows self-update, so every later `self-update` failed.

## Decision

1. `src/os/resolve-program.mjs` `resolveProgram(name)` returns an absolute path or null. It looks only in absolute PATH entries (empty, `.`, relative and drive-relative entries are skipped) and, for `pwsh.exe` and `cmd.exe` on Windows, in `%ProgramFiles%\PowerShell\7` and `%SystemRoot%\System32`. On a real Windows host an entry or a root must be `X:\` or `\\server` (a rooted path without a drive means the current drive), PATH entries are trimmed and unquoted, and the system fallbacks must be existing files. It never returns a bare name.
2. `portableInvocation` resolves the program and the `pwsh.exe` of a `.ps1` shim through it and throws an ENOENT error when nothing is found. `spawnPortableSync` returns the shape of a failed spawn (`error.code === 'ENOENT'`, `status === null`) and `spawnPortable` a child that emits that `error`, so each feature keeps its own "not available" handling. Every start goes through this funnel: `windows-acl`, `pty-run` (which also resolves the program it runs and the `pwsh.exe` of `Start-Process`), `open-url`, `macos-terminal` (`/usr/bin/osascript`) and `doctor` (which no longer uses a shell string) were moved onto it. The other PATH scanners (`resolveCodexHookNodePath`, `resolveThroughlineOnPath`, `resolveGrokBin`) skip non-absolute entries. Names inside a PowerShell command string (`& 'npm.cmd'` in `self-update`) are found by PowerShell's own command lookup, which does not search the current folder, so they stay. `src/spawn-scan.test.mjs` lists the only files that may import `node:child_process` and checks that injected starters default to the funnel.
3. `src/os/powershell-quote.mjs` `psQuote` doubles each of the five single-quote characters with itself (a typographic quote is never turned into `'`) and refuses NUL; `portable-spawn-sync`, `pty-run`, `self-update` and `shell` use it.
4. The self-update lock writes `owner.json` (pid, token, start time) right after the folder is made. It is taken over when that pid is not running, when it has no valid owner for a minute, or when it is older than 30 minutes (a recycled pid cannot keep it). The stale lock is renamed away (atomic, so only one updater wins). Before the version check, a journal left in `promoting` is rolled back from its saved files (never completed: the staged copy may be gone). The lock is removed at the end only when its token is still ours. A live owner keeps the "already running" failure. A takeover rolls back only the journal that the displaced owner's `owner.json` names (it must be a uuid-named folder directly under the recovery root); the new `owner.json` keeps naming it until the rollback is done, and a failed rollback keeps the lock so the next update finishes it. Any other `promoting` journal is left inert and never applied (SEC-287).

## State: self-update lock

| state | event | next |
|---|---|---|
| no lock | update | lock + owner.json, run, release in finally |
| lock, owner alive, under 30 minutes | update | fail (EEXIST), nothing changed |
| lock, owner pid dead | update | take over, roll back only the `promoting` journal named by the dead owner's `owner.json`, run |
| lock, owner pid dead, the named journal cannot be rolled back (its saved copy is missing) | update | keep the lock naming that journal and fail; every later update retries until the journal is removed by hand (no product path leaves such a journal) |
| lock, no valid owner.json, under a minute | update | fail (an updater may still be writing it) |
| lock, no valid owner.json over a minute, or any lock over 30 minutes | update | take over |
| interrupted update | none | lock stays; the next update takes it over |

## Consequences

- A program that is on neither an absolute PATH entry nor a known system location is "not available"; a relative `THROUGHLINE_CODEX_CLI_BIN` is not run. The runtime-error report's `sign_command` is the user's own command from an ACL-checked credential file and is out of scope.
- Not run on a real Windows host by the author: the lookup order is Node/libuv behaviour; the Windows CI runner exercises the resolver and the lock.
