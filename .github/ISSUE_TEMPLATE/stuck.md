---
name: I got stuck
about: Dobby did not work, or did something you did not expect
title: "Stuck: <what you were trying to do>"
labels: beta-report
---

<!--
Nothing here is sent for you. You copy and paste it yourself.
Before you post, read every block and delete anything private:
client or company names, repo names you do not want public, file paths with
your user name, tokens, keys, email addresses, Discord or Slack ids.
Replace them with <removed>.
-->

## What were you trying to do?

<!-- One or two sentences. What did you type, what did you expect, what happened? -->

## `dobby doctor`

```text
(paste the full output of: dobby doctor)
```

## `dobby status` (last 50 lines)

```text
(paste the output of: dobby status | tail -n 50)
```

## `dobby trace <id>`

<!-- Use the id of the ticket that got stuck (dobby status shows it). Skip this block if no ticket was involved. -->

```text
(paste the output of: dobby trace <id>)
```

## Anything else

<!-- Your operating system, node version, and whether Dobby was running as a background service or in `dobby start`. -->
