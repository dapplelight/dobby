# @dobby-ai/reviewer

An independent pull request reviewer that runs on your own machine, with the Claude Code you already have.

- **Local first.** It runs `git` and `gh` here, and one read-only `claude -p`. Nothing is posted, pushed or merged.
- **No database, no service, no GitHub Actions, no webhooks.** One command, one answer.
- **Read only.** The model gets Read, Grep and Glob, no shell. The diff and `git log` are put in the prompt for it. It cannot edit files, run commands or reach the network, and `~/.ssh`, `~/.config` and `.env` files are denied.

## Use

You need Node 24 or newer, [Claude Code](https://claude.com/claude-code) (`claude`) on your PATH, and for pull requests the [GitHub CLI](https://cli.github.com) (`gh`), logged in.

```bash title="Terminal"
npx @dobby-ai/reviewer                 # the current branch against its base branch
gh pr checkout 123 && npx @dobby-ai/reviewer 123   # pull request 123
```

It prints a verdict first, then the findings, most severe first. Each finding has the file and line, the problem, the input or state that makes it fail, and a fix.

| Exit code | Meaning |
|---|---|
| `0` | pass: no high or medium finding |
| `1` | fail: at least one high or medium finding |
| `2` | the review could not run (no base branch, `claude` failed, unreadable answer) |

Options: `--repo owner/name` (when the folder has no GitHub remote), `--base <branch>`, `--model haiku|sonnet|opus` (default `sonnet`), `--config <file>`, `--json` (the report as JSON).

With a pull request number the checkout must be that pull request's head (`gh pr checkout 123`): the reviewer reads callers and tests around the diff, so it needs the real files. With no number and nothing committed on the branch, it reviews your uncommitted changes.

## What it checks

Real defects only: wrong results, crashes, data loss, security holes, broken migrations, races, missing error handling at a trust boundary. No style comments. A change that gets green by weakening tests (deleting or skipping a test, loosening an assert, lowering a coverage bar) is always a high finding. If the repo's `CLAUDE.md` or `AGENTS.md` has a `## Code Review Rules` section, those rules count as defects too.

It also tells the model where else the repo uses each changed exported function or type (from `graphify-out/graph.json` when the repo has one, else `git grep`), and lists the diff lines that look like weakened tests.

## Settings

Everything is optional. Put a `.dobby-review.json` in the repo root (or pass `--config`):

```json
{ "strictness": "assertive", "excludePaths": ["docs/**"], "riskBump": true, "impact": false }
```

| Key | Default | What it does |
|---|---|---|
| `strictness` | `"default"` | `chill`: high and medium only. `assertive`: also low findings (edge cases, missing tests). |
| `excludePaths` / `includePaths` | `[]` | Globs. Excluded files are not reviewed; with `includePaths`, only those are. |
| `maxFindings` | `0` | 0 = no cap; findings are ranked, most severe first. |
| `reviewer` | `"auto"` | Pin the model: `haiku`, `sonnet` or `opus`. `--model` wins. |
| `riskBump` | `false` | Use Opus when a changed file matches `riskPaths` (auth, secrets, payments, migrations, ...). |
| `riskPaths` | auth, token, secret, payment, migration, ... | Words or globs that make a file risky. |
| `contextPack` | `true` | Callers, tests and recent history from the repo graph, when there is one. |
| `impact` | `true` | Usages outside the diff of each changed exported symbol. |
| `testGuard` | `true` | List weakened-test lines for the reviewer. |
| `oracleCheck` | `observe` | `off`, `observe` or `enforce`: list test asserts whose expected value is built from the result for the reviewer (`enforce` only). |

A bad value drops the whole file and the defaults run, with a note in the output. The same keys are what Dobby reads under `review` in its config, so settings carry over.

## From code

```ts
import { reviewLocal } from "@dobby-ai/reviewer"
const r = reviewLocal({ cwd: process.cwd(), pr: 123 }) // { verdict: "pass" | "fail" | "error", report, markdown }
```

`run` (git and gh) and `claude` can be passed in to swap them.

## Part of Dobby

This is the reviewer [Dobby](https://github.com/dapplelight/dobby) runs on its own pull requests, cut out so it works without Dobby. Dobby adds the parts that need a database and a long-running process: automatic reviews every 15 minutes, PR comment commands, one editing walkthrough comment, commit statuses, learning from 👎, and fix tickets. Those stay in the Dobby repo (`src/reviewer/commands.ts` and `src/graphs/review.ts`) and use this code unchanged.

MIT licensed.
