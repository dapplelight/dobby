---
title: "Install the reviewer in Claude Code"
description: "Add Dobby's pull request reviewer to Claude Code as a plugin, in two commands. No Dobby install needed."
sidebar: { group: Guides, order: 19 }
---

This gives you Dobby's code review inside Claude Code, on any repo, even one Dobby does not manage. You do not need to install Dobby itself.

## Install

1. Add the Dobby plugin source.

   ```bash title="Terminal"
   claude plugin marketplace add dapplelight/dobby
   ```

2. Install the reviewer.

   ```bash title="Terminal"
   claude plugin install dobby-reviewer@dobby
   ```

Then ask Claude Code for a review in any repo: `/dobby-reviewer:review 123` reviews pull request 123, and `/dobby-reviewer:review` reviews the current branch against main. The review is read-only. It lists the real bugs, most severe first, and ends with pass or fail. It never comments, pushes or merges.

:::note
This is the same review rubric Dobby uses, run inside your own Claude Code session. It does not need Dobby, and it does not post statuses or comments. For reviews on every pull request, see [Reviews](reviews.md).
:::
