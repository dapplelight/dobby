<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/readme/mark-dark.svg">
  <img src="docs/readme/mark-light.svg" width="72" height="72" alt="">
</picture>

# Dobby

**Your own AI dev team. Your rules.**<br>
Free and open source, on your own computer. It builds, tests and reviews, and goes as far on its own as you let it.

[![npm](https://img.shields.io/npm/v/dobby-ai?label=npm&labelColor=171612&color=0d7b43)](https://www.npmjs.com/package/dobby-ai) [![License: MIT](https://img.shields.io/badge/license-MIT-0d7b43?labelColor=171612)](LICENSE) [![Status: public beta](https://img.shields.io/badge/status-public%20beta-ad5118?labelColor=171612)](docs/manual/install.md)

[Website](https://dobby.dapplelight.in) · [Docs](https://dobby.dapplelight.in/docs) · [Your first hour](docs/manual/first-hour.md) · [Security](docs/manual/security.md)

</div>

## Set up with Claude Code

Copy this into Claude Code:

```
Set up Dobby for me: read and follow https://dobby.dapplelight.in/docs/agent-setup.md
```

```text
$ dobby limits
Running · 5-hour 22% (cap 60%) · week 31% of 50%
5-hour ▕██░░░░░░░░▏ 22%
week   ▕███░░░░░░░▏ 31% (cap 50%)
```

<p align="center"><sub>Dobby paces itself inside your plan. Made-up numbers.</sub></p>

## How it works

```mermaid
flowchart LR
  T[Your ticket] --> P[Plan]
  P --> B[Build<br>in a sandbox]
  B --> Q[Test]
  Q --> R[Review]
  R -- sent back --> B
  R --> Y{{You merge}}
```

- **Runs on your machine.** Builders work in an OS sandbox. Their commands get no network and no credentials. Only Dobby pushes, after the checks pass.
- **Runs on your own plan.** It uses the AI plan you already pay for, or an API key, and paces itself so part of your weekly limit is left for you.
- **Your code stays with you.** It goes only to your model provider. Usage stats are off unless you turn them on.

## Why Dobby Review is different

The reviewer runs on your machine, on your own Claude subscription. No third party sees your code, and it costs nothing beyond the plan you already pay for.

| | Dobby Review | Hosted AI reviewer |
| --- | --- | --- |
| Where the review runs | Your machine | The vendor's servers |
| Who sees your code | You and your model provider | The vendor too |
| What you pay | Your existing Claude plan | A separate subscription, usually per seat |
| Inline findings, walkthrough comment, pass/fail merge check | Yes | Varies by product |
| Comment commands (`ask`, `fix`, `learn`) | Yes | Varies by product |
| Catches a pull request that gets green by weakening tests | Yes | Varies by product |

Dobby's column lists only what ships today. See [Review commands](docs/manual/reviews.md) and [docs/reviewer.md](docs/reviewer.md). Want the reviewer to post as its own GitHub App, with no server and no shared key? See [Why your own app](docs/reviewer.md#why-your-own-app).

## Quick start

You need macOS or Linux (WSL2 on Windows), Node 24, git with `user.name` and `user.email` set, and, recommended, 15 GB of free disk. Dobby runs on Claude Code only today. Support for other agent harnesses is coming.

Set your git name and email (check them with `git config user.email`), sign in to the GitHub CLI, let git push with that sign-in, then sign in to Claude Code (a Pro or Max plan, or an Anthropic API key). `claude` opens a session: type `/login`, finish in the browser, then `/exit`.

```sh
git config --global user.name "Your Name"
git config --global user.email you@example.com
gh auth login
gh auth setup-git
claude
```

On a machine with no browser, run `claude setup-token` and set `CLAUDE_CODE_OAUTH_TOKEN` to the token it prints.

On Linux or WSL2, first follow [Install on Linux or WSL2](docs/manual/install-linux.md): it installs bubblewrap, socat and ripgrep, unblocks them on Ubuntu 24.04 and later, and says to install `gh` from GitHub's apt repo. Dobby tests the sandbox in `dobby init`.

Install Dobby. This puts the `dobby` command on your PATH. `npx dobby-ai init` also runs setup, but it does not keep the `dobby` command.

```sh
npm i -g dobby-ai
dobby init
```

If npm 11 warns `npm warn allow-scripts ... not yet covered by allowScripts` for dobby-ai (its preinstall script) or better-sqlite3 (its install script), Dobby still works. See [Install](docs/manual/install.md).

`dobby init` looks for repos with a GitHub remote in ~/projects, ~/code, ~/dev, ~/src, ~/work, ~/Developer, ~/repos and ~/GitHub. For another folder, run `dobby init --projects <folder>`.

A repo's tests must pass on main before `dobby init` adds it, because Dobby checks every build with them. For a first bug-fix ticket, pick a repo whose tests already pass. To add one repo by name or path later, run `dobby init <repo>` (add `--yes` with no terminal).

Setup asks before it installs the background jobs that build while you are away. To try Dobby without them, skip the jobs and keep `dobby start` open in a terminal:

```sh
dobby init --no-jobs
dobby start
```

`dobby init` asks questions in the terminal. In a script or a shell with no terminal, add `--yes` to take the defaults.

On a fresh install `dobby init` pauses merges: Dobby opens pull requests but does not merge them. Run `dobby resume merges` before your first ticket is built, or its pull request waits for you.

Then write a ticket: a project, a title and a done-when line.

```sh
dobby add shopfront "Fix the footer spacing" "the footer has 16px padding on phones"
dobby status
```

[Your first hour](docs/manual/first-hour.md) follows that ticket to a merged pull request.

## The team

Each role is a separate agent run with its own instructions.

| Role | Its job |
| --- | --- |
| Product Manager | Ranks problems and writes specs. |
| Engineering Manager | Plans the work and queues tickets. |
| Designer | Specs screens before a UI build. |
| Builder | Writes the change, in the sandbox. |
| Tester | Tries to break it before review. |
| Code Reviewer | Reviews every pull request. |
| Chief of Staff | Sends a morning and evening brief. |
| Coach | Each night, finds one mistake the team keeps making and proposes a fix for it. |

## What waits for you

- When `dobby init` finishes on a fresh install, Dobby opens pull requests but does not merge them until you run `dobby resume merges`.
- Deploys wait for your tap by default, and a migration that changes existing data always waits.
- The safety preset (Balanced, Strict or Autonomous) decides which other changes wait for you.
- You can approve from the terminal, Discord, or any MCP client.

## Docs

The docs are at [dobby.dapplelight.in/docs](https://dobby.dapplelight.in/docs). The same pages are in [docs/manual](docs/manual/), and `dobby docs` prints them in your terminal.

- [Your first hour](docs/manual/first-hour.md)
- [What waits for you](docs/manual/what-waits.md)
- [Security and the sandbox](docs/manual/security.md)
- [CLI reference](docs/manual/cli.md)

## Development

```sh
npm install
npm test              # unit tests, fast
npm run e2e           # tickets from start to merge, with a fake Claude and a fake GitHub (tests/e2e); offline
npm run coverage      # everything above, with a line-coverage gate on src/
npm run typecheck
npm run docs          # regenerate the generated manual pages and llms.txt
```

## Contributing

Pull requests are welcome. Start with [CONTRIBUTING.md](CONTRIBUTING.md), and look for issues labelled [good first issue](https://github.com/dapplelight/dobby/labels/good%20first%20issue). Questions and ideas go in [Discussions](https://github.com/dapplelight/dobby/discussions). To report a security problem, see [SECURITY.md](SECURITY.md).

## License

MIT. Some skills are copied from other projects and keep their own licenses: see [THIRD_PARTY.md](THIRD_PARTY.md).
