---
title: "Review commands in a PR"
description: "Get a pull request reviewed by Dobby, steer the review from a PR comment, and change how strict and how automatic reviews are."
sidebar: { group: Guides, order: 8 }
---

Dobby reviews every pull request it opens. Other pull requests are reviewed when you ask.

## What makes Dobby Review different

- **It runs on your machine.** The review runs in a clone on your computer. You install nothing on GitHub.
- **It uses your own Claude subscription.** No third party sees your code. It goes only to Claude, which you already use.
- **It costs nothing extra.** No per-seat or per-review fee, only the plan usage you already pay for. Pull requests Dobby did not open are reviewed only when you ask, so no usage is spent unasked.

| | Dobby Review | Hosted AI reviewer |
|---|---|---|
| Where the review runs | Your machine | The vendor's servers |
| Who sees your code | You and your model provider | The vendor too |
| What you pay | Your existing Claude plan | A separate subscription, usually per seat |
| Inline findings and a walkthrough comment | Yes | Varies by product |
| Pass/fail check that gates the merge | Yes | Varies by product |
| Comment commands (`ask`, `fix`, `learn`) | Yes | Varies by product |
| Catches a pull request that gets green by weakening tests | Yes | Varies by product |
| Checks the pull request against its ticket's done-when | Yes | Varies by product |

The Dobby column lists only what ships today. Hosted products differ and change, so check the one you compare against.

## Ask for a review

Comment on the pull request:

```text title="PR comment"
@dobby review
```

Dobby replies within 15 minutes. With `review.instant` set to `on`, it checks GitHub every 60 seconds and starts the review at once. [PR comment commands](pr-commands.md) lists every command.

To review now from the terminal:

```bash title="Terminal"
dobby review acme/shop 412
```

:::caution
Comments are read by the `listener` job, which is installed with Discord. Without Discord, keep `dobby start` running.
:::

## Mark a finding as intentional

Reply in the reviewer's thread. Later reviews of the repo leave it out.

```text title="PR comment"
@dobby learn
```

## Review every pull request

```bash title="Terminal"
dobby config set review.auto drafts
```

| `review.auto` | Reviews |
|---|---|
| `off` | Dobby's own pull requests and the ones you ask for. The default. |
| `drafts` | Every open pull request except drafts. |
| `on` | Every open pull request. |

## Make reviews stricter or looser

```bash title="Terminal"
dobby config set review.strictness chill
```

| `review.strictness` | Reports |
|---|---|
| `chill` | High and medium findings. |
| `default` | The default set. |
| `assertive` | Low findings too, such as missing tests. |

Every review setting is in the [configuration reference](config.md#review). To gate merges on another reviewer, see [Add an external reviewer](external-reviewer.md). To run the review by hand inside Claude Code, see [Install the reviewer in Claude Code](reviewer-plugin.md).

## Prove findings before they are posted

Set `review.proof` to `mark` or `drop` (default `off`). Dobby then has the reviewer write a failing test for each finding in the pull request's worktree and runs it with your project's own test command. A finding whose test fails is posted with a collapsed "Proof" block: the command, its exit code and the last lines of its output. A finding it could not prove is tagged "unverified" (`mark`) or left out (`drop`). When a review gates a merge, `drop` still marks, so a dropped finding can never let a change through. With no test command found, every finding is unproven and the summary says so.

## Test coverage before and after

`review.coverage` is `auto` by default (set `off` to never run it). When the repo has a coverage tool, each review runs it on the pull request's base and on its head in two throwaway worktrees, and the walkthrough summary shows the total before and after and the changed lines left untested, for example `Coverage: 100.0% -> 50.0% (-50.0 points). Changed lines left untested: app/math.ts 5-8.`

Dobby detects c8, nyc, vitest (with a coverage provider or a `--coverage` script), jest, `bun test`, pytest-cov and `go test`, from the repo's own files. To use something else, set `review.coverageCommand`: it runs in each worktree after the install step and must leave an lcov file (`coverage/lcov.info`, `lcov.info` or `coverage.lcov`) or a Go cover profile (`cover.out`). Any language that can write lcov works.

Two findings can come out of it. A drop in the total bigger than `review.coverageDrop` (default 1 point) is a low finding on the first untested changed line, so it never blocks a merge by itself. Untested changed lines in a risky path (`review.riskPaths`) are a medium finding. With no coverage tool, or a run that fails (failing tests make the numbers meaningless), the summary gets one quiet line and there is no finding. This runs your test suite twice per review; lines the report does not list, and files the tests never load, are not counted as untested.

`review.screenshots.bugs` (off by default, per-repo override like the other review settings) is a hook for attaching a screenshot to a proven visual finding. Dobby does not capture or host screenshots yet: there is no preview capture or image hosting to reuse, so today every proven finding carries its text proof only, whatever this setting says. The screenshot line appears once a capture is wired in.

## What every review checks

These are on by default.

| Check | What it does | Setting |
|---|---|---|
| Callers | For each exported function, type or API the pull request changes, the reviewer is given where else the repo uses it and checks those callers against the new behaviour. A break is reported at the caller's line, even outside the diff. | `review.impact` |
| Weakened tests | Lines that delete or skip a test, loosen an assert or lower a coverage bar are listed for the reviewer. Each real one is a high finding. | `review.testGuard` |
| Tests that cannot fail | An added assert whose expected value is computed from the result under test (`assert.deepEqual(r, asSkipped(r))`) is listed for the reviewer like a weakened test. `observe` (default) only records it, `enforce` sends it to the reviewer, `off` skips the check. The same problem on several lines is one finding with all its lines. | `review.oracleCheck` |
| The ticket | The pull request is checked against its ticket's done-when line: each part met, missed or unclear, plus changes nobody asked for. | `review.ticketCheck` |
| Repo rules | A finding you dismiss with `@dobby learn`, 👎 or `@dobby rule` is left out of later reviews of the repo. `dobby rules <owner/repo>` lists what it learned. A `REVIEW.md` in the repo adds your own rules, read from the base branch so a pull request cannot rewrite them. | `review.learn`, `review.reviewFile` |

## Review depth by risk

```bash title="Terminal"
dobby config set review.depth auto
```

With `review.depth` set to `auto`, a diff of only docs and tests gets a quick pass on Haiku. A diff that touches a risky path (`review.riskPaths`), or is large, gets Opus plus an independent second reviewer whose findings are merged in. Everything else is reviewed as before. The walkthrough comment shows the depth, why, and what it cost. The default is `off`.

A re-review reads only the commits pushed since the last one. `review.rereviewModel` set to `sonnet` lets those re-reviews drop from Opus to Sonnet unless the new commits touch a risky path.

## Fix one comment

With `review.fixOne` on, reply `@dobby fix` in one of the reviewer's threads. Dobby builds a fix for just that comment, checks it, pushes it to the same branch and resolves the thread. On Discord, a failed review's card gets a Fix button per comment. It is off by default; `@dobby fix` on the pull request itself still fixes all open high and medium findings.

## Choose who finds the bugs

`review.engine` picks the reviewer. `dobby` (the default) is Dobby's own. `claude-code` runs Claude Code's built-in `/code-review` in the pull request's worktree. Its findings go through the same proof, inline comments, verdict and fix rounds. `both` runs the two on the same commit, posts one of them (`review.enginePrimary`) and records both for `dobby scoreboard`.

## Post as your own GitHub App

By default the reviewer posts as your own `gh` login. To post as an app instead, run:

```bash title="Terminal"
dobby review app create
```

It makes a private GitHub App for you in one browser click, saves its key in your secrets file and never prints it. There is no shared Dobby server: only you hold the key. Then run `dobby review app` to check it on each repo. With the app, a failed review is a Request changes review and a pass is an Approve.

## See what a review did

```bash title="Terminal"
dobby trace acme/shop#412
```

Prints one tree per review round: each model call, tool call and decision, with time and cost. `dobby trace <ticket id>` does the same for a whole ticket.

When a PR gets its first review, the tick log has one line per project: `first review pass|fail · <project>: N% of PRs pass the first review (a of b, last 14 days)`.
