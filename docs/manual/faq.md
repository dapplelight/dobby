---
title: "Questions people ask"
description: "Short answers to the usual doubts: how Dobby compares to other agents, limits, cost, safety and who runs it."
sidebar: { group: Start, order: 4 }
---

Short answers to what people ask first. More are under "See all questions" at the bottom. For anything else, start at [Your first hour](first-hour.md).

## Will it burn my Claude limits?

No. By default Dobby uses at most half your week, and you can change that. It never starts work when either window is at 100%, so it never spends Claude's extra usage. See [Pacing](pacing.md).

## Is this against Anthropic's terms?

Dobby runs the official `claude` program, logged in as you, on your own code. It doesn't share or resell usage, and it paces slowly. If you'd rather pay per call, use an API key.

## Will it break production at 3am?

Not on its own. Deploys and data migrations always wait for you, and merges do too until you turn that off. See [What waits for you](what-waits.md).

## You're giving an AI shell access to my machine.

Each builder runs in the OS sandbox (Seatbelt on macOS, bubblewrap on Linux):

- Writes only inside its own worktree
- No network
- No credentials; SSH keys, GitHub login and cloud configs are hidden
- Cannot push or deploy

Dobby pushes only after review. See [Security](security.md#what-a-builder-can-reach).

## Won't it just ship AI slop faster?

Each pull request has to pass your tests and a review by a second model before you see it, and you decide what merges. See [Reviews](reviews.md).

## What's the catch?

There's no account, paid tier or cloud service. It's MIT licensed. I built it for my own projects and use it on them every day.

## Claude Code has Routines. Why this?

A routine is one saved prompt that runs in Anthropic's cloud when a schedule or GitHub event fires. Dobby is a queue on your machine:

- One list of tickets across all your repos, in priority order
- Build, tests, separate review and fix rounds for each ticket
- Merges, deploys and migrations wait for you
- Your weekly limit is paced, so a night of work doesn't eat tomorrow

They work fine together: routines for events, Dobby for the backlog.

## Is this Grok Bot or MausBot again?

Those are bots you chat with. Dobby works through a backlog of tickets and hands you reviewed pull requests.

| | Grok Bot, MausBot | Dobby |
|---|---|---|
| You talk to it in | A chat window | A ticket, from chat, the terminal or Claude Code |
| Pull requests | Through the agent or plugins | Opens them, gets a second model to review, fixes, then waits for your yes |
| Your plan limits | Not listed | Paced across the 5-hour and weekly windows |
| Deploys and migrations | Not listed | Always wait for you |
| Learns from failures | Not listed | Every night, as rule changes you approve |
| Runs on | Their servers or your desktop | Your machine only |

"Not listed" means their public pages, as of November 2026, do not mention it. MausBot runs many engines. Dobby has Codex, Gemini and local models in an off-by-default [preview](providers.md).

## Check these answers yourself

Paste this into Claude Code, Codex or any agent you use. It reads the code and tells you which answers hold up.

```text title="Prompt"
Check Dobby's claims for me. Don't trust the docs; check the code.

Read https://dobby.dapplelight.in/docs/faq/ and the source at https://github.com/dapplelight/dobby.

For each answer on that page, find the code that backs it and say true, partly true or false, with the file and line. Start with these:
1. It never starts work when the 5-hour or weekly Claude window is at 100%.
2. Deploys and data migrations always wait for the owner.
3. Builders run in an OS sandbox with no network and no credentials, and cannot push.
4. Nothing is sent home unless I opt in.
5. Every diff is scanned for secrets before it is pushed.

Then search the web for tools that do the same job and tell me plainly where Dobby is better, worse or the same.
```

<details>
<summary>See all questions</summary>

### Is it a fork of something?

No. It was written from scratch, and the code is public.

### Devin, Jules and the Copilot agent already do this.

They're hosted and paid. Dobby is free, runs on your machine and uses the Claude plan you already have.

### Why not OpenHands or another open agent?

They build the agent. Dobby uses Claude Code as the agent and adds what's around it: the queue, review, pacing and approvals.

### I can run Claude Code myself in 5 minutes.

For one task, do that. Dobby is for the 20 small tickets you never get to.

### It's a wrapper around `claude -p`.

Yes. When Claude Code gets better, so does Dobby.

### Nobody needs an AI merging their pull requests.

Dobby doesn't merge without your yes unless you tell it to.

### I don't have this problem.

If you work on one repo, you may not. It's for people with several projects and little time.

### It'll be dead in 3 months.

Maybe. It's MIT and runs locally, so your copy keeps working and anyone can fork it.

### Who reviews the reviewer?

You. `dobby read reviewers` shows how often each review model's findings were right, per project.

### My repo is too complex for this.

For big features, probably. It does best on small, clear tickets.

### How is this different from auto-merging Dependabot?

Dobby writes the change from a ticket in plain words. Dependabot only bumps versions.

### Running all week on a subscription isn't normal use.

Dobby keeps part of your week free by default. Or use an API key and pay per call.

### Why only Claude?

Claude Code works best for this today. Codex, Gemini and local models are in [preview](providers.md).

### What does a ticket cost?

Median over 186 tickets shipped last week, at API prices:

| Size | Cost |
|---|---|
| Small | $0.80 |
| Medium | $3.30 |
| Large | $5.40 |

On a plan this comes out of your usage, not your card. Every pull request shows its own cost.

### Will it leak my keys into a pull request?

Each diff is scanned for secrets before it's pushed. Pushes to public repos that contain your private words are refused.

### Does it phone home?

No, unless you opt in. Crash reports and usage stats are off by default, and `DO_NOT_TRACK=1` keeps them off. See [Stats](stats.md).

### Auto-update from npm is a supply-chain risk.

Set `autoUpdate: "off"` (or `false`) and Dobby tells you about updates instead of installing them. Set `autoUpdate: "ask"` and it posts a note first and installs only after you say yes (`dobby update yes`). After any update, a setting you have not set whose default changed keeps its old value until you say yes (`dobby update defaults accept`).

### One person built this.

Yes. The code is small, tested and documented, and MIT, so anyone can take it over.

### Built by AI and reviewed by AI. Can I trust it?

Most of Dobby's code was written by Dobby, and each change went through the same tests and review it runs on your code.

### No web app?

Not yet. Dobby runs from the terminal, Claude Code, Discord, Slack or Telegram.

### Does it run on Linux or Windows?

Tested on macOS. Linux, and Windows through WSL2, are in preview. See [Install on Linux](install-linux.md).

### Why trust a beta with my repos?

Start with a side project. The defaults are cautious for that reason.

</details>
