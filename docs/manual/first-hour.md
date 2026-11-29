---
title: "Your first hour"
description: "A guided first run: set Dobby up, write one small ticket, watch it become a reviewed pull request, and merge it."
sidebar: { group: Start, order: 3 }
---

You will give Dobby one small ticket and follow it to a merged pull request. Most of the hour is waiting.

Pick a repo you own on GitHub whose tests pass on main. The setup leaves out a repo whose tests fail (see [Install](install.md#your-repos-tests-must-pass)). For a bug-fix ticket, the bug must not already break a test.

## Set up

Do the [Install](install.md) steps first: git name and email, the GitHub and Claude Code sign-ins. Then, in this order:

1. Install Dobby, pick your repo and take the recommended answers. Say yes to the background jobs.

   ```bash title="Terminal"
   npm i -g dobby-ai
   dobby init
   ```

   To try Dobby without the background jobs, run `dobby init --no-jobs` instead. Then keep `dobby start` open in a terminal. Nothing builds while it is closed.

2. Check that every required row has a tick. With `--no-jobs`, the background jobs row is a `·` note ("skipped by choice"), not a red cross. That is expected.

   ```bash title="Terminal"
   dobby doctor
   ```

3. Turn merges on. When `dobby init` finishes on a fresh install, it pauses merges. Do this before the build: a pull request that passes review while merges are paused waits for you. If this says merges are not paused, they are already on.

   ```bash title="Terminal"
   dobby resume merges
   ```

## Write a ticket

Use your repo's folder name in place of `shopfront`.

```bash title="Terminal"
dobby add shopfront "Fix the footer spacing" "the footer has 16px padding on phones"
```

It prints the ticket number. Yours may differ, because the setup can file a few tickets of its own first. Use your number in the steps below.

```text title="Output"
#7 size M, risk medium (words)
```

The last part is the done-when line. The [Tester](glossary.md#tester) checks the work against it.

On a private repo, `dobby add` also prints a line saying the ticket will appear as a GitHub issue on that repo at the next sync. Add `--no-issue` to skip the issue.

## Watch it build

1. See what is building.

   ```bash title="Terminal"
   dobby status
   ```

2. Follow your ticket's steps. Run it every few minutes.

   ```bash title="Terminal"
   dobby show 7
   ```

You will see the build, your tests, then the Tester. On a new repo, Dobby first reads the repo once. To read it and build the ticket right away, run `dobby run 7`. That one command builds, reviews and merges the ticket in one go, so the pull request may already be merged before you read it.

If the ticket fails, read why with `dobby show 7`, then run it again:

```bash title="Terminal"
dobby retry 7
```

A failed ticket is queued again. A ticket stuck in fixing starts over, and its pull request is closed.

:::note
If `dobby status` says `Paused: 5-hour window at ... (pace cap)`, Dobby is leaving room in your plan. It prints the command that lifts the cap for this window. See [Pacing](pacing.md).
:::

## Read the pull request

Open your repo's Pull requests tab on GitHub. Dobby's pull request has the review's findings, a summary and a cost comment.

## Merge it

1. Wait for the review. When it passes, Dobby merges the pull request itself (merges were turned on in Set up). The review runs in `dobby start` or the background jobs. It can finish before you open the pull request, so it may already be merged.

2. If your safety preset holds it for you instead, merge it yourself:

   ```bash title="Terminal"
   dobby merge 7
   ```

Refresh the pull request on GitHub. It is merged.

:::tip
Your [safety preset](what-waits.md) decides which pull requests wait for you.
:::

## Next

- [Write a good ticket](write-a-ticket.md)
- [Answer what waits for you](answer-what-waits.md)
- [The loop: ticket to merge](how-it-works.md)
