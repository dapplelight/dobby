# Contributing to Dobby

Thanks for helping. Small fixes are welcome as much as big ones.

## Ask first, or just open a pull request

- A question or an idea you are not sure about: start a thread in [GitHub Discussions](https://github.com/dapplelight/dobby/discussions).
- A bug: open an issue with the bug form.
- A small fix (a typo, a clearer message, a missing test): open a pull request straight away.
- A big change: open an issue or a discussion first, so you do not build something we cannot merge.

New here? Pick one from the issues labelled [good first issue](https://github.com/dapplelight/dobby/labels/good%20first%20issue). [docs/good-first-issues.md](docs/good-first-issues.md) lists more ideas, each small and with a clear "done when". Say in the issue that you are taking it, so two people do not do the same one.

## Set up

You need Node 24 or newer, git, and macOS or Linux (WSL2 on Windows). The tests were written on macOS. Some of them need launchd and the macOS sandbox, and fail on Linux on their own.

```sh
git clone https://github.com/dapplelight/dobby.git
cd dobby
npm install
npm test
```

`npm install` may print a warning about install scripts for `better-sqlite3`. That is fine.

You do not need a Claude account, a GitHub login or any key to run the tests. They use a fake Claude and a fake GitHub.

## Run the tests

| Command | What it does |
| --- | --- |
| `npm test` | The unit tests. Run this before every pull request. |
| `npm test -- tests/sizes.test.ts` | One test file. |
| `npm run test:changed` | Only the test files your branch could affect (changed, or importing a changed file); lists any file over 5 s as slow. Quick check while working; the full `npm test` still runs before merge. |
| `npm run typecheck` | The TypeScript check, for the CLI and the dashboard. |
| `npm run e2e` | Tickets from start to merge, with a fake Claude and a fake GitHub. Offline. |
| `npm run coverage` | The tests with a line-coverage gate on `src/`. |
| `npm run docs` | Rebuilds the generated manual pages and `llms.txt`. |

The tests make commits in temporary repos. If git complains about a missing name or email, set `GIT_AUTHOR_NAME`, `GIT_AUTHOR_EMAIL`, `GIT_COMMITTER_NAME` and `GIT_COMMITTER_EMAIL` for the run. CI does the same.

Tests live in `tests/` and use the built-in `node:test` runner with `node:assert`. There is no test framework to install. Copy the style of a nearby test file.

## What a good pull request looks like

- It does one thing. Two unrelated fixes are two pull requests.
- It has a test when it changes behaviour, and the test fails without your change.
- `npm test` and `npm run typecheck` pass.
- Some manual pages are generated (they say so in their first lines). Change the source, run `npm run docs`, and commit both.
- It uses plain words in messages, docs and comments. Short sentences, no jargon.
- It never contains secrets, real names, email addresses or paths from your own computer.

Fill in the pull request template. It is short.

## How review works

Every pull request is read by an automated reviewer first. It is Dobby's own reviewer: it comments on the lines it has doubts about and sets a pass or fail check. A maintainer then reads the pull request and decides. You can answer the reviewer in the comments. It is fine to say you disagree and why.

CI runs the tests on every pull request. A pull request from a fork runs on GitHub's own machines.

## Reporting a security problem

Do not open a public issue. Read [SECURITY.md](SECURITY.md).

## Rules for everyone

Be kind. [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) says what that means here.

By contributing you agree that your work is released under the [MIT license](LICENSE), like the rest of the project.
