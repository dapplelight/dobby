---
title: "Cap spend"
description: "Keep more of your Claude plan for yourself, switch to an API key with a dollar cap, limit one ticket, and see what each pull request cost."
sidebar: { group: Guides, order: 10 }
---

## Keep more of your weekly plan

Dobby stops starting work at this share of your week. Setup asks "How much of your weekly Claude use can Dobby have? The rest stays yours." The default for new installs is 50. A cap you already set is kept.

```bash title="Terminal"
dobby config set pacing.weekCap 80
```

```text title="dobby limits"
Running · 5-hour 34% (cap 60%) · week 49% of 80%
```

Builds that are still running count against both caps, because Claude's usage reading lags behind them. Several builders can't all start just under the cap and go over it together. Each running build counts as `pacing.weekPerBuild` (default 0.5) of the week.

When Dobby can't read your usage, it can't confirm there is room under your cap, so nothing new starts until the reading comes back. To pace on an estimate instead, set `pacing.unconfirmed` to `fallback`.

A fresh install spends nothing until you queue a ticket. Planning, the Engineering Manager and Scout wait until then (`pacing.idleUntilQueued`).

## Claude extra usage

Claude can bill extra usage once you reach 100% of your 5-hour or weekly window, if you have turned it on. Dobby stops at 100% of either window, so it never spends extra usage, even when extra usage is turned on in Claude:

- No build, review, eval or deploy fix starts at 100%, and a run in progress doesn't take its next step there.
- The keep-building buttons on the pause message go up to 90%, never 100%.
- The near-reset raise of the 5-hour cap stops at `pacing.nearResetMax` (default 90).

Your own Claude sessions are not affected. Only Dobby holds back.

## Run on an API key

:::tip
The quickest way is `dobby init`. When Claude Code is not signed in, it asks "Plan or API key?".
:::

To set it up by hand:

1. Add the key to your secrets file.

   ```bash title="~/.config/dobby/secrets.env"
   DOBBY_API_KEY=<key>
   ```

2. Set the mode and the dollar caps.

   ```json title="config.json"
   { "billing": { "mode": "apiKey", "dailyUsd": 20, "weeklyUsd": 100 } }
   ```

3. Check the key. The "API key" row makes one small real call.

   ```bash title="Terminal"
   dobby doctor
   ```

<details>
<summary>Anthropic says "This API key is not scoped to a workspace"</summary>

Create the key inside a workspace in Console, or set the workspace id:

```bash title="Terminal"
dobby config set billing.workspaceId wrkspc_...
```

</details>

## Cap one ticket

Each size has a most one ticket may spend, in percent of your week (`budget` on each size). On by default for new installs: S 1, M 3, L 8. Existing setups keep the sizes they have.

```bash title="Terminal"
dobby sizes
```

When a ticket reaches its budget, its work is saved on its branch and it comes to you with four buttons:

| Button | What it does |
|---|---|
| ➕ Give it 50% more | Raises this ticket's cap once and resumes from the saved branch and handoff notes. |
| ✂️ Split the rest | The Engineering Manager splits what is left into smaller tickets. |
| 🙋 Take over | Pauses it and leaves its branch to you. |
| ✖️ Drop | Drops the ticket. |

A ticket can get 50% more only once. The next time it runs over, the first button is gone.

Percent of your week is worked out from your own usage readings. Until Dobby has enough of them, it uses your plan (`pacing.plan`: `pro`, `max5x`, `max20x` or `ultra`; default `pro`, so early numbers err high).

## See what a pull request cost

Each pull request Dobby opens gets a comment like this:

```text title="PR comment"
Cost of this PR: 0.42% of your week
| Stage    | Cost  | Runs            |
| Planning | 0.03% | 1               |
| Build    | 0.30% | 2 (1 fix round) |
| Tester   | 0.05% | 2               |
| Review   | 0.04% | 2 heads         |
```

| Command | Shows |
|---|---|
| `dobby cost <id>` | The same table for one ticket. |
| `dobby usage [days]` | Spend by model, from the Claude logs on this computer. |
| `dobby receipt [days]` | A one-line receipt and an image card. |
