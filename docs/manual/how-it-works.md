---
title: "The loop: ticket to merge"
description: "How a ticket becomes a merged pull request: tickets and their states, goals, and each step a build goes through."
sidebar: { group: Concepts, order: 1 }
---

Every change goes through the same steps. Each step is a separate Claude Code run that can only do its own job.

```text
ticket → build → tests → Tester → pull request → review → merge or wait for you → deploy
```

## Tickets

A ticket has a project, a title, a done-when line, a size and a priority. You write them, and the Engineering Manager and Product Manager propose them.

The Tester checks the finished work against the done-when line. That line decides whether a build counts as done.

| State | Meaning |
|---|---|
| `backlog` | Written, not queued. |
| `ready` | Queued, waiting for a free builder. |
| `running` | A builder is working on it. |
| `fixing` | Its pull request is open, with a fix round or merge pending. |
| `shipped` | Merged. |
| `failed` | Out of builds or fix rounds. The branch keeps the work. |
| `declined` | You declined or cancelled it. |
| `split` | Replaced by smaller tickets. |

Your own tickets start in `ready`. Tickets from agents start in `backlog`.

A ticket whose done-when line has more than 3 numbered parts is split when it arrives, into chained tickets of at most 3 parts each (`split.maxParts`). Each one waits for the one before it to ship.

A project you add with `dobby init <project>` waits for you before its first build. Dobby shows the goal, the test and install commands and the rules it drafted. Run `dobby confirm <project>`, or tap Confirm on its card, and its tickets start. With `--yes` it is confirmed at once.

With several builders, the next one takes work from the project with the fewest builds running. One project cannot take every builder.

## Goals

A goal is a larger outcome that tickets belong to. Dobby reads goals from GitHub milestones or from a project file's Goals list.

## From ticket to merge

| Step | What happens | If it fails |
|---|---|---|
| Build | A builder writes the change on its own branch and worktree. | |
| Tests | Your install and test commands run in the sandbox. | One fix attempt. |
| Tester | Checks the work against the done-when line. | Sent back once. |
| Pull request | Dobby pushes the branch and opens it. | |
| Review | The Code Reviewer reads it. | Up to 2 fix rounds, then it waits for you. |
| Merge | Dobby merges the exact commit that passed. | Held if your safety preset says so. |
| Deploy | Sends you a Deploy tap and waits, unless `safety.deploy` is `"auto"`. | |

A ticket gets at most 3 builds. A branch that no longer merges cleanly goes to you instead of a builder.

No new build starts while the disk that holds the worktrees has less than 3 GB free (`build.minFreeGb`). You get one notice when that hold starts.

## Failing tests

- A test that fails on the branch is run once more when Dobby is idle, so a slow or flaky run does not fail the ticket.
- A test that fails on main too is not the ticket's fault. It is excused, and Dobby files one fix ticket for it. Dobby reads the failing test names from bun, node:test, jest, vitest and pytest output.
- A test the pull request adds gets no second run. It has to pass (`gates.rerunNewTests`).

## Gates

Each check that can stop a build or a review is a gate, set to `off`, `observe` or `enforce`. `observe` runs it and records "would have blocked" with the reason, but never blocks. `enforce` blocks. The defaults are in the [configuration reference](config.md#gates). A project can change one with a `gates_<key>: value` line in its project file.

A pull request Dobby opens carries a `Verified-by:` line, and so does its merge commit:

```text
Verified-by: tests=pass tester=pass review=2 rounds device=none app=none flows=none verify=none
```

`app` and `flows` stay `none` until the project sets `appStart`. Then, after the tests pass, Dobby starts the app, waits for `appUrl`, runs the Playwright flows in `flowsDir`, and stops the app. A failing flow puts its steps, error and screenshot path in the PR body. The `gates.app` and `gates.flows` settings decide whether a failure blocks (`enforce`) or is only recorded (`observe`, the default). Flows run through the project's own package manager (found by its lockfile) and its own Playwright. A flow that cannot start, because Playwright is not installed or never ran, is stamped `flows=unavailable` and recorded as `unavailable`: it never blocks and never counts as a would-block. `dobby gates` shows each gate's mode, would-block count, false-alarm rate and unavailable count per project; `dobby gates experiment <project>` adds the `flows-enforce-<project>` A/B (observe against enforce, 20 tickets per arm; read it with `dobby experiment report`). `verify` stays `none` until you set `builderVerify` to `on`: then the builder runs the app and uses its own change before it finishes. See [Let the builder check its own change](verify-skill.md).

Set `externalCheck` to a command of your own and Dobby runs it after the tests pass, in the builder sandbox: exit 0 passes, anything else fails (`gates.externalCheck`, `observe` by default). If the command writes a JSON report at `externalCheckReport` (default `.visual/report.json`, shape `{ "findings": [{ "text", "image" }] }`), the Code Reviewer gets the findings and up to 5 images with the PR; they never go into the PR body. The `Verified-by:` line then gets `external=pass`, `fail`, `excused(reason)` or `unavailable`.

## Watch a ticket

```bash title="Terminal"
dobby status shop
dobby trace 95
```

`dobby status <project>` shows only that project. `dobby trace <id>` prints one trace for the ticket: each stage, model call, tool call and decision Dobby made, with time and cost. Add `--follow` to watch it live. The dashboard's ticket page shows the same trace.

## Why each step is separate

The builder has no network and no credentials. Only Dobby's own process can push, open pull requests and merge.

So a builder misled by a ticket or a dependency still cannot push or deploy. See [Security and the sandbox](security.md).
