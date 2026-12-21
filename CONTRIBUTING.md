# Contributing

Thanks for helping with Throughline. Keep changes small and focused on one problem.

## Setup

- Node.js >= 22.13.
- `npm install`, then run the CLI from the clone with `node bin/throughline.mjs <command>`.

## Before you open a pull request

- `npm test` runs the tests for the files you changed; `TESTGATE_FULL=1 npm test` runs the whole suite. Tests are isolated from your real data by `src/test-env.mjs`, so import it in any new test file.
- `npm run verify:docs` must pass when you touch Markdown, README tables or links.
- Add a test with each behavior change, and a line under `[Unreleased]` in [CHANGELOG.md](CHANGELOG.md).
- Design decisions that change a public contract go in [docs/adr/](docs/adr/).

## Scope

- Fix the reported problem at its source; do not change unrelated behavior or specs in the same pull request.
- Keep Throughline standalone and local: no new network calls, accounts, or telemetry.

## Security issues

Do not file them publicly; follow [SECURITY.md](SECURITY.md).

## License

By contributing you agree that your work is released under the [MIT License](LICENSE).
