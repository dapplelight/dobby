---
title: "Drive Dobby from Claude (MCP)"
description: "Connect Dobby to Claude Code or Claude Desktop over MCP, so Claude can read status, file tickets and ask you before it merges or deploys."
sidebar: { group: Guides, order: 7 }
---

MCP lets Claude Code or Claude Desktop talk to Dobby. Ask Claude "what is Dobby doing?", have it file a ticket, or let it ask you before it merges. Anything that merges, deploys or spends your plan asks you first.

## Connect Claude to Dobby

1. Connect Dobby to Claude Code. Say yes when it asks.

   ```bash title="Terminal"
   dobby add mcp
   ```

2. Restart Claude Code and ask it for your Dobby status.

## What Claude can do

| Tool | Does |
|---|---|
| `dobby_read` | Status, limits, tickets, cost, scoreboard and pauses. |
| `dobby_docs` | Lists, reads and searches these docs. |
| `dobby_ticket` | Adds or queues tickets. A ticket Claude adds waits in the backlog until you queue it: when Claude tries to queue it, your client asks you yes or no. |
| `dobby_pause` | Pauses or resumes a part of Dobby. |
| `dobby_decide` | Approves, declines, cancels, retries, merges or deploys. Asks you first every time. |
| `dobby_setup_progress` | For an agent that sets Dobby up for you: records which setup stage is working, waiting, done, skipped or failed. `dobby status` and the dashboard show it. See [Set Dobby up for a user](agent-setup.md). |

## When Claude cannot ask you

:::note
If Claude cannot ask you, the item goes to Needs you and waits for your tap. Queueing a ticket Claude filed works the same way: yes queues it, no changes nothing and is not retried, and the yes can only come from your client's own question, never from what Claude sends. Dobby never runs a data migration from MCP.
:::

## Other setups and the full reference

Open the section you need.

<details>
<summary>Claude Desktop</summary>

`dobby add mcp` also prints this block for `claude_desktop_config.json`, with the full path to `dobby`:

```json title="claude_desktop_config.json"
{
  "mcpServers": {
    "dobby": { "command": "<path to dobby>", "args": ["mcp"] }
  }
}
```

</details>

<details>
<summary>All values for each tool</summary>

<!-- values:start -->
| Tool | Argument | Values |
|---|---|---|
| `dobby_read` | `view` | `status`, `inbox`, `parked`, `limits`, `list`, `show`, `job`, `cost`, `scoreboard`, `reviewers`, `gates`, `guard-report`, `receipt`, `pauses`, `drain`, `overspend`, `stats-report`, `listen`, `start`, `dashboard`, `mcp`, `init`, `secrets`, `telemetry-serve`, `do`, `help`, `version`, `policy`, `safety`, `trace`, `graph`, `usage`, `ideas`, `capacity`, `brief`, `sizes`, `providers`, `update`, `doctor`, `verify-board`, `config`, `goals`, `rules`, `role`, `tools`, `api`, `experiment` |
| `dobby_docs` | `op` | `list`, `read`, `search` |
| `dobby_ticket` | `op` | `add`, `queue`, `answer`, `hint`, `edit`, `unpark`, `take-over`, `budget-more`, `split-rest`, `allow-round`, `apply-finding`, `dismiss-finding`, `rule-from-finding`, `unqueue`, `done`, `reorder`, `goal`, `make-ticket`, `dismiss-idea`, `feedback`, `depend`, `size`, `idea`, `touch`, `ask` |
| `dobby_pause` | `op` | `pause`, `resume`, `status`, `config-set`, `api-set`, `tools-set`, `stats-set`, `usage-sample`, `usage-log`, `health`, `graphify` |
| `dobby_decide` | `op` | `approve`, `decline`, `cancel`, `retry`, `merge`, `deploy`, `confirm`, `run`, `tick`, `coach`, `pm`, `lead`, `cos`, `onboard`, `dedupe`, `company`, `featuremap`, `eval`, `eval-review`, `verify-skill`, `review`, `review-scan`, `review-instant`, `jobs`, `service`, `uninstall`, `migrate`, `discord`, `slack`, `telegram`, `timelapse`, `experiment-set`, `role-set`, `goals-import`, `rules-rm` |
<!-- values:end -->

`dobby_read` view `status` also takes an optional `project`: every section then shows only that project, like `dobby status <project>`. An unknown project returns the known names as an error.

Watching: `dobby_read` view `status` (and `dobby status`) take `since`, a token or a time. Each full status ends with `token: s-...`; pass it back as `since` (`dobby status --since s-...`). When ticket states, the inbox and the pauses are the same, the reply is one line, `no change since <time>`, plus the token, and a watcher does not re-read the whole status. While builders are paused and nothing is running, that line also says so and when the pause started. A time works the same way when the state was first seen at or before it. To watch for work, prefer Monitor on ticket events over a timer that calls status; if you must poll, pass `since`.

View `inbox` lists what waits for you (merges, deploys, questions, stuck tickets), like `dobby inbox`.

Cards inside Claude (off by default): `dobby config set mcp.apps true`, then restart `dobby mcp`. In a client that supports MCP Apps (local stdio only for now), `dobby_read` views `status` and `inbox` also draw a card. The inbox card has the same buttons as the dashboard home; a tap calls `dobby_decide` (or `dobby_ticket` answer), which still asks you yes or no first, so the card never acts on its own. Other clients, and the setting off, get the same plain text as always.

Resources: `dobby://docs/<topic>`, `dobby://ticket/<id>/log`, `dobby://ticket/<id>/diff`, and the team's skills at `skill://<name>/SKILL.md`. Prompts: `morning_status`, `triage_inbox`.

`job_status` (argument `id`) is a standalone read-only tool: where one running ticket is (stage, last update, last step, share of its build cap used). It gives the same text as `dobby_read` view `job`.

Input size cap: a tool call with more than `mcp.maxToolInputElements` array items and object keys (nested ones count too; default 200) is refused with a tool error and nothing runs. Change it with `dobby config set mcp.maxToolInputElements <n>`.

</details>

<details>
<summary>Every command</summary>

Every command in `dobby help --all` has a form here under the same name. Words a command takes after its name go in the `args` list. A command that only runs in a terminal answers with the reason as an error.

<!-- commands:start -->
| Command | MCP | Needs your yes |
|---|---|---|
| `init`, `setup` | Terminal only: it asks you questions one by one; use init --yes | no |
| `add` | `dobby_ticket` op `add` | no |
| `status` | `dobby_read` view `status` | no |
| `inbox` | `dobby_read` view `inbox` | no |
| `limits` | `dobby_read` view `limits` | no |
| `list` | `dobby_read` view `list` | no |
| `docs` | `dobby_docs` op `list`, `read`, `search` | no |
| `--version` | `dobby_read` view `version` | no |
| `doctor` | `dobby_read` view `doctor` | no |
| `secrets` | Terminal only: it asks for the value hidden, so it is never in a tool call | no |
| `uninstall` | `dobby_decide` op `uninstall` | yes |
| `cancel` | `dobby_decide` op `cancel` | yes |
| `pause` | `dobby_read` view `pauses`; `dobby_pause` op `pause`, `status` | yes |
| `resume` | `dobby_pause` op `resume` | yes |
| `queue` | `dobby_ticket` op `queue` | yes |
| `size` | `dobby_ticket` op `size` | yes |
| `run` | `dobby_decide` op `run` | yes |
| `show` | `dobby_read` view `show`, `job` | no |
| `cost` | `dobby_read` view `cost` | no |
| `trace` | `dobby_read` view `trace` | no |
| `guard-report` | `dobby_read` view `guard-report` | no |
| `gates` | `dobby_read` view `gates` | no |
| `receipt` | `dobby_read` view `receipt` | no |
| `approve` | `dobby_decide` op `approve` | yes |
| `decline` | `dobby_decide` op `decline` | yes |
| `merge` | `dobby_decide` op `merge` | yes |
| `deploy` | `dobby_decide` op `deploy` | yes |
| `answer` | `dobby_ticket` op `answer` | yes |
| `hint` | `dobby_ticket` op `hint` | yes |
| `edit` | `dobby_ticket` op `edit` | yes |
| `retry` | `dobby_decide` op `retry` | yes |
| `done` | `dobby_ticket` op `done` | no |
| `takeover` | `dobby_ticket` op `take-over` | no |
| `allowround` | `dobby_ticket` op `allow-round` | yes |
| `budgetmore` | `dobby_ticket` op `budget-more` | yes |
| `splitrest` | `dobby_ticket` op `split-rest` | no |
| `confirm` | `dobby_decide` op `confirm` | yes |
| `parked` | `dobby_read` view `parked` | no |
| `unpark` | `dobby_ticket` op `unpark` | no |
| `unqueue` | `dobby_ticket` op `unqueue` | no |
| `depend` | `dobby_ticket` op `depend` | yes |
| `reorder` | `dobby_ticket` op `reorder` | no |
| `goal` | `dobby_ticket` op `goal` | no |
| `applyfinding` | `dobby_ticket` op `apply-finding` | yes |
| `dismissfinding` | `dobby_ticket` op `dismiss-finding` | no |
| `findingrule` | `dobby_ticket` op `rule-from-finding` | no |
| `rules` | `dobby_read` view `rules`; `dobby_decide` op `rules-rm` | yes |
| `ideaticket` | `dobby_ticket` op `make-ticket` | yes |
| `ideadrop` | `dobby_ticket` op `dismiss-idea` | no |
| `dashboard` | Terminal only: it starts a web server that keeps running | no |
| `mcp` | Terminal only: it is this MCP server | no |
| `jobs` | `dobby_decide` op `jobs` | yes |
| `feedback` | `dobby_ticket` op `feedback` | yes |
| `config` | `dobby_pause` op `config-set`; `dobby_read` view `config` | no |
| `timelapse` | `dobby_decide` op `timelapse` | yes |
| `stats` | `dobby_read` view `stats-report`; `dobby_pause` op `stats-set` | yes |
| `start` | Terminal only: it runs until you press Ctrl-C | no |
| `usage` | `dobby_read` view `drain`, `overspend`, `usage` | no |
| `usage-log` | `dobby_pause` op `usage-log` | yes |
| `experiment` | `dobby_read` view `experiment`; `dobby_decide` op `experiment-set` | yes |
| `goals` | `dobby_read` view `goals`; `dobby_decide` op `goals-import` | yes |
| `tick` | `dobby_decide` op `tick` | yes |
| `graph` | `dobby_read` view `graph` | no |
| `eval` | `dobby_decide` op `eval` | yes |
| `eval-review` | `dobby_decide` op `eval-review` | yes |
| `verify-skill` | `dobby_decide` op `verify-skill` | yes |
| `verify-board` | `dobby_read` view `verify-board` | no |
| `idea` | `dobby_ticket` op `idea` | yes |
| `ideas` | `dobby_read` view `ideas` | no |
| `pm`, `strategize` | `dobby_decide` op `pm` | yes |
| `dedupe` | `dobby_decide` op `dedupe` | yes |
| `tools` | `dobby_read` view `tools`; `dobby_pause` op `tools-set` | yes |
| `company` | `dobby_decide` op `company` | yes |
| `onboard` | `dobby_decide` op `onboard` | yes |
| `featuremap` | `dobby_decide` op `featuremap` | yes |
| `lead` | `dobby_decide` op `lead` | yes |
| `cos` | `dobby_decide` op `cos` | yes |
| `brief` | `dobby_read` view `brief` | no |
| `ask` | `dobby_ticket` op `ask` | yes |
| `listen` | Terminal only: it keeps running and holds the chat connection | no |
| `telemetry-serve` | Terminal only: it runs a receiver that stays up until you stop it | no |
| `service` | `dobby_decide` op `service` | yes |
| `discord` | `dobby_decide` op `discord` | yes |
| `review` | `dobby_decide` op `review` | yes |
| `review-instant` | `dobby_decide` op `review-instant` | yes |
| `review-scan` | `dobby_decide` op `review-scan` | yes |
| `scoreboard` | `dobby_read` view `scoreboard` | no |
| `reviewers` | `dobby_read` view `reviewers` | no |
| `capacity` | `dobby_read` view `capacity` | no |
| `touch` | `dobby_ticket` op `touch` | yes |
| `api` | `dobby_read` view `api`; `dobby_pause` op `api-set` | yes |
| `health` | `dobby_pause` op `health` | yes |
| `graphify` | `dobby_pause` op `graphify` | yes |
| `coach`, `scout` | `dobby_decide` op `coach` | yes |
| `safety` | `dobby_read` view `safety` | no |
| `policy` | `dobby_read` view `policy` | no |
| `migrate` | `dobby_decide` op `migrate` | yes |
| `update` | `dobby_read` view `update` | no |
| `providers` | `dobby_read` view `providers` | no |
| `role` | `dobby_read` view `role`; `dobby_decide` op `role-set` | yes |
| `do` | Terminal only: it is the listener's runner for button taps | no |
| `help` | `dobby_read` view `help` | no |
| `sizes` | `dobby_read` view `sizes` | no |
| `usage-sample` | `dobby_pause` op `usage-sample` | yes |
| `slack` | `dobby_decide` op `slack` | yes |
| `telegram` | `dobby_decide` op `telegram` | yes |
<!-- commands:end -->

`pause` and `resume` ask only for `all`, `merges`, `deploys` and a project. Over HTTP, merge, deploy, approve, decline and cancel always wait in Needs you.

</details>

<details>
<summary>Connect over HTTPS from a phone or remote Claude</summary>

The dashboard serves the same tools at `/mcp`. Export `DASHBOARD_TOKEN` from your secrets file first.

```bash title="Terminal"
dobby add mcp --http --url <tunnel address>
```

Over HTTP, merge, deploy, approve, decline and cancel always wait in Needs you.

</details>
