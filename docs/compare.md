# Dobby vs Claude Code background agents vs Copilot coding agent

**Status: draft, not yet tested with developers.** The ticket asks for three developers who use one of these tools to read this table and say what would make them switch, and for only the rows they agree with to stay. That has not happened yet. Do not publish this page, link it from the README or put it on the website until it has. The Dobby column is checked against this repo's docs. The other two columns are written from memory of the vendors' public docs as of November 2026: re-check each cell against the current vendor docs before showing it to anyone.

| | Dobby | Claude Code background and scheduled agents | Copilot coding agent |
| --- | --- | --- | --- |
| **Pacing against limits** | Reads your 5-hour and weekly plan usage every 10 minutes, spreads the rest of the week across the 5-hour windows, and stops starting work at 95% of the week by default ([Pacing](manual/pacing.md)). | Runs draw on the same plan limits as your own sessions. Nothing spreads the work out for you. | Draws on your premium request allowance and Actions minutes. Nothing paces it against the rest of your week. |
| **Independent review before merge** | A separate reviewer run with its own instructions reviews each pull request Dobby opens, and its pass/fail check gates the merge. With `review.depth` set to `auto` (the default is `off`), a risky diff also gets an independent second reviewer ([Reviews](manual/reviews.md)). | No review step in the agent run. You can ask a session or a GitHub Action to review, but the author is not forced to be a different run. | The agent's pull request needs a human review before it merges. Copilot code review is a separate feature you turn on. |
| **Where code runs** | Your machine, in an OS sandbox. Builder commands get no network and no credentials ([Security](manual/security.md)). | Local sessions run on your machine. Cloud and scheduled runs use the vendor's servers. | A GitHub-hosted environment. |
| **Cost** | Free and open source. You pay your model provider: your existing plan or an API key. | Your Claude plan or API usage. | A Copilot subscription, plus premium requests and Actions minutes. |
| **Multi-repo queue** | One ticket queue across all the repos you add. Tickets are ranked and built in turn ([First hour](manual/first-hour.md)). | A session or run per repo. | An issue assigned in each repo. |
| **What needs the owner** | Set by the safety preset. Balanced holds data migrations, client sites and releases. Deploys wait for a tap by default ([What waits](manual/what-waits.md)). | Permission prompts in a session. You open and merge the pull request. | Approving workflow runs and reviewing the pull request. |

## Before this page goes public

1. Re-check every cell in the two right-hand columns against the vendors' current docs.
2. Show the table to three developers who use Claude Code background agents or the Copilot coding agent. Ask each: "What would make you switch?" and "Which of these rows do you disagree with?"
3. Delete every row fewer than all three agree with, and record their answers in the pull request that publishes this page.
