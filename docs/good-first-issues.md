# Good first issues

Twenty-five small jobs, found by reading the code. Each one should take an hour or two. None needs a Claude account or any key.

How to use this page:

- Look at the open issues first. A maintainer copies these drafts into issues with the `good first issue` label, so yours may already exist.
- Say in the issue that you are taking it.
- Check the claim before you start. The code moves, and a draft may be out of date. If it is, say so in the issue and pick another.
- Set-up and test commands are in [CONTRIBUTING.md](../CONTRIBUTING.md).

Every "test" job below means: add a few cases to a file in `tests/` (or a new file there), using `node:test` and `node:assert` like the files next to it.

## Missing tests for small functions

### 1. Test `spendText`

`spendText` in `src/spend-text.ts` writes what was spent in three ways: a percent of the week on a plan, dollars on an API key, and "at API rates" when a plan has no percent. No test file mentions it.

- Files: `src/spend-text.ts`, a new `tests/spend-text.test.ts`
- Done when: tests cover an API key, a plan with a percent, a plan with `null`, `undefined` and `NaN` for the percent, and a percent like `1.2345` that gets rounded.

### 2. Test `ghReason`

`ghReason` in `src/milestones.ts` turns the raw output of a failed `gh` call into a sentence a person can act on (gh missing, not signed in, anything else). No test covers it.

- Files: `src/milestones.ts`, `tests/` (a new file or an existing milestone-related one)
- Done when: tests cover the missing-`gh` case, the not-signed-in case, an unknown message (the last line is used) and empty output ("GitHub did not answer").

### 3. Test `didYouMean`

`didYouMean` in `src/config.ts` suggests the nearest known setting name when someone misspells one. It is only exercised by accident today.

- Files: `src/config.ts`, `tests/config.test.ts`
- Done when: tests show a one-letter typo gets a suggestion, capital letters are ignored, a name three edits away gets no suggestion, and the `at` prefix is added to the suggestion.

### 4. Test `describeIssue`

`describeIssue` in `src/config.ts` turns a validation error into `key.path: got X; allowed: Y`. No test calls it directly.

- Files: `src/config.ts`, `tests/config.test.ts`
- Done when: tests cover a wrong choice, a number that is too big, one that is too small, a wrong type (boolean and whole number get plain wording), and a missing value ("got nothing").

### 5. Test `heldWhy`

`heldWhy` in `src/sizes.ts` says why a ticket is not built yet: a size set to `ask`, a size that planning splits first, or the same with planning paused.

- Files: `src/sizes.ts`, `tests/sizes.test.ts`
- Done when: tests cover a size that builds (returns `null`), one set to `ask`, one set to `split` with planning running, and one set to `split` with planning paused.

### 6. Test `sqlList` and `sizeGuide`

Two helpers in `src/sizes.ts` have no tests: `sqlList` builds a quoted list for an SQL `IN (...)` and `sizeGuide` writes the "S = ..., M = ..." sentence for prompts.

- Files: `src/sizes.ts`, `tests/sizes.test.ts`
- Done when: tests cover an empty list (gives `''`), one name, several names, and a size with no description (falls back to its tier).

### 7. Test `parseGoalAnswer`

`parseGoalAnswer` in `src/goalmatch.ts` reads a model's one-line answer such as `{"goal": 12}` and returns the goal id only when it is one of the goals offered.

- Files: `src/goalmatch.ts`, `tests/size-goals.test.ts`
- Done when: tests cover a valid id, an id written as `"G12"`, `null`, an id that is not in the list, and text with no JSON at all.

### 8. Test that every safety preset covers every category

`PRESETS` in `src/presets.ts` must give an action for each of the nine categories, and `EVERY_MERGE` must have an entry for each preset name. Nothing checks that, so adding a category and forgetting a preset would fail only later.

- Files: `src/presets.ts`, `tests/safety.test.ts`
- Done when: a test loops over `PRESET_NAMES` and `CATEGORIES` and checks that every combination holds one of the allowed actions, and that `strict` is never less careful than `balanced` for any category.

### 9. Test `sizeScoreText`

`sizeScoreText` in `src/goalreport.ts` writes the "Per size (shipped, median cost, median rounds)" line of the Monday brief. Only the code that feeds it is tested.

- Files: `src/goalreport.ts`, a test file in `tests/`
- Done when: tests cover an empty list (returns an empty string), one size, several sizes, and a size whose median cost is `null` (shown as `$0.00`).

### 10. Test the work-in-progress line of `queuePlace`

`queuePlace` in `src/queue-place.ts` writes lines such as "3 queued for shop, building 1 of 3, next in ~20 min". The "place in line" text is easy to break, and the typical-build-time part has no direct test.

- Files: `src/queue-place.ts`, `tests/queue-place.test.ts`
- Done when: tests, using an in-memory database like the other tests, cover one running ticket, two running tickets (shown as a range), waiting with no builder, and a project onboarded longer ago than `progressDays` (no line).

## Confusing or inconsistent CLI messages

### 11. Make `dobby policy explain` and `dobby safety explain` fail like other commands

When these two commands get the wrong arguments, they print a usage line and exit with code 0, so a script cannot tell it failed. Other commands (for example `dobby secrets set`) set a failing exit code.

- Files: `src/cli.ts` (the `policy` and `safety` cases)
- Done when: wrong arguments print the same usage text to the error stream and exit with code 1, and a test in `tests/commands.test.ts` or the e2e tests checks the exit code.

### 12. Add `dobby` to the usage lines that lack it

Some usage lines say `usage: rules <owner/repo>`, `usage: depend <id> <parent id|none>`, `usage: idea ...`, `usage: featuremap ...`, `usage: size ...` and `usage: touch ...`. Others say `usage: dobby ...`. A person copying the line into a terminal gets "command not found".

- Files: `src/cli.ts`
- Done when: every `usage:` line starts with `usage: dobby <command>`, and one test checks that, for example by reading `src/cli.ts` and matching the pattern.

### 13. Fix the usage line for `dobby slack`, `dobby telegram` and `dobby discord`

With a missing or wrong word, these print `usage: slack invite | setup | test`, without `dobby`.

- Files: `src/cli.ts` (the `slack` / `telegram` / `discord` case)
- Done when: the line reads `usage: dobby slack invite | setup | test` (with the right platform name), and a test covers the output.

### 14. Use one way to exit in the timelapse commands

`dobby timelapse verify` with missing arguments calls `process.exit(1)` straight away, while most commands set `process.exitCode = 1` and let the program finish. A direct exit can cut off output that is still being written.

- Files: `src/cli.ts` (the `timelapse` case)
- Done when: the missing-argument path sets `process.exitCode = 1` and breaks out like its neighbours, and the exit code is still 1.

### 15. Say what `dobby sizes broken` found when it finds nothing

The command prints "Every ticket has a configured size." when nothing is wrong. When rows are listed there is no line saying how many, or what to do next.

- Files: `src/sizing.ts` (`brokenSizes`), `src/cli.ts` (the `sizes` case)
- Done when: a non-empty list is followed by one line that says how many tickets were listed and that `dobby size <id> <size>` changes one, and a test checks both outputs.

## Docs gaps

### 16. Fill in the `builders.progressDays` row of the config page

The settings table in `docs/manual/config.md` shows `builders.progressDays` with default "unset" and an empty description. In the code (`src/queue-place.ts`) it defaults to 7 and means "for this many days after a project is added, show its place in line; 0 means never".

- Files: the source of the config table (find where `docs/manual/config.md` is generated with `scripts/gen-docs.ts`), then run `npm run docs`
- Done when: the row shows the real default and a one-line description, and the generated page and its source agree.

### 17. Link the troubleshooting and glossary pages from the README

The "Docs" list in `README.md` links four pages. The page for fixing common problems and the glossary are not in it, and that is where a person who just got stuck needs to go.

- Files: `README.md`
- Done when: the Docs list has links to `docs/manual/troubleshooting.md` and `docs/manual/glossary.md`, and the links work.

### 18. Document `dobby scout` as the old name of `dobby coach`

`src/cli.ts` still accepts `dobby scout` and `dobby strategize`, but `dobby help --all` does not list them. The config page says the `scout.*` settings still work as aliases for `coach.*`.

- Files: `src/commands.ts` (the help text), `src/cli.ts`, then `npm run docs`
- Done when: the `coach` help line says `scout` still works as an old name, and the generated CLI page shows it.

### 19. Say what `dobby usage-sample` is

`dobby usage-sample` is run every two minutes by the listener to record plan usage, and it prints nothing. It is not in the CLI page, so a person who sees it in a process list cannot tell what it is.

- Files: `docs/manual/background-jobs.md`
- Done when: the background jobs page says which job runs `usage-sample`, how often, and that it is safe to ignore.

### 20. Turn `stuck.md` into a form

`.github/ISSUE_TEMPLATE/stuck.md` is a long text template that asks people to paste the output of `dobby doctor`, `dobby status` and `dobby trace`. The new bug and feature templates are forms. Make this one a form too, so the boxes are separate and the privacy warning comes first.

- Files: `.github/ISSUE_TEMPLATE/stuck.md` (replace with `stuck.yml`)
- Done when: `stuck.yml` has the same questions in separate boxes, keeps the `beta-report` label, and the privacy warning is the first thing on the page.

## Small defaults and set-up files

### 21. Add an `.nvmrc`

`package.json` says Node 24 or newer, but nothing tells `nvm`, `fnm` or `asdf` which version to use when someone opens the folder.

- Files: `.nvmrc`
- Done when: `.nvmrc` holds `24`, and CONTRIBUTING.md mentions it in one line next to the Node requirement.

### 22. Add an `.editorconfig`

The code uses two-space indents, no semicolons and a final newline. A new editor will guess differently.

- Files: `.editorconfig`
- Done when: it sets UTF-8, LF line endings, two-space indents and a final newline for `*.ts`, `*.tsx`, `*.mjs`, `*.json`, `*.md` and `*.yml`, and Markdown keeps its trailing spaces.

### 23. Warn on Linux before the test run starts

CI runs on macOS because some tests need launchd and the macOS sandbox. On Linux, a person sees a pile of failures with no hint why.

- Files: `scripts/test.ts`
- Done when: on any platform other than macOS, `npm test` prints one short line first ("Some tests need macOS and fail on Linux; see CONTRIBUTING.md") and then runs as before. It does not change the exit code.

### 24. Make the test script's git identity optional

CONTRIBUTING.md tells people to set four `GIT_*` variables when git has no name or email. The test script could set safe defaults itself for the child process, only when they are missing, so `npm test` just works on a clean machine.

- Files: `scripts/test.ts`
- Done when: with no git name or email configured, `npm test` still passes the git-related tests, a configured identity is never overwritten, and the extra step in CONTRIBUTING.md is removed.

### 25. Add the setup and test commands to the pull request template check

The pull request template lists the checks as a text list. A small script that reads `package.json` and fails when the commands named in `CONTRIBUTING.md` (`npm test`, `npm run typecheck`, `npm run e2e`, `npm run coverage`, `npm run docs`) are not real scripts would keep the docs honest.

- Files: a new test in `tests/` that reads `package.json` and `CONTRIBUTING.md`
- Done when: the test passes today, and fails if a script named in CONTRIBUTING.md is removed from `package.json`.
