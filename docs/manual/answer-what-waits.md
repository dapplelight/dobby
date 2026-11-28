---
title: "Answer what waits for you"
description: "Approve, decline, merge, deploy, answer or retry the items in Needs you, from the terminal, the dashboard, Discord or Claude."
sidebar: { group: Guides, order: 2 }
---

Everything that waits is in Needs you on the dashboard's Home page. Each row has its actions on it.

## From the terminal

```bash title="Terminal"
dobby approve 41
dobby decline 41
dobby merge 41
dobby deploy shopfront
```

| Command | Does |
|---|---|
| `approve <id>` | Approves a waiting ticket. |
| `decline <id>` | Declines it. On a ticket that is not waiting, it cancels it. |
| `merge <id>` | Merges a pull request that waits for you. |
| `deploy <project>` | The Deploy tap. |
| `answer <id> "<words>"` | Answers a builder's question and queues the ticket again. |
| `hint <id> "<words>"` | Adds a hint for the next build. |
| `edit <id> --title "<text>" --done-when "<text>" --after 12,15,20` | Changes a ticket's title, done rule or what it waits on (any of them; `--after none` drops the waits). A ticket waiting on several tickets starts only when all of them shipped. Works on any ticket that is not shipped or declined; a running ticket's Tester reads the new text at its next check. |
| `retry <id>` | Queues a failed ticket again, or restarts a stuck one. |
| `allowround <id>` | Allows one more fix round on its pull request. |
| `takeover <id>` | Pauses the ticket and leaves its branch to you. |
| `cancel <id>` | Stops the build and closes its pull request and branch. |

:::caution
A migration that changes existing data still waits for its own tap.
:::

## Elsewhere

| Where | How |
|---|---|
| Dashboard | Merge, deploy, decline and retry wait 8 seconds with an Undo. |
| Discord | Each item in `#needs-you` has Approve and Decline buttons. |
| Claude | `dobby_decide` asks you to confirm every time. |
