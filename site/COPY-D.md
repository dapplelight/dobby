# /v2 copy changes (agent voice)

Old, then new. Everything else on the page is unchanged from the first /v2 build.

| Where | Old | New |
|---|---|---|
| Nav button | Get started | Summon Dobby |
| Hero button | `npm i -g dobby-ai && dobby init` (copy block) | Summon Dobby, copies the agent prompt in place (shows "Copied"); the prompt box sits under the headline, the terminal command is the second option |
| How it works | One-line ticket to merge-ready PR. | Write one line. Get a PR ready to merge. |
| Team | Eight agents, one job each. | Dobby brings eight agents, one job each. |
| Fake tests | Catches agents gaming the test suite. | Dobby catches agents gaming the test suite. |
| Review | Tests, QA and code review on every PR. | Every PR is tested, checked and reviewed before you see it. |
| Sandbox | Builders run sandboxed. | Your Builder works in a sandbox. |
| Plan | Runs on the AI subscription you already pay for. | Dobby runs on the AI subscription you already pay for. |
| Safety | You set the auto-merge policy. | You tell Dobby what it may merge. |
| Approvals | Approve from the terminal, chat or MCP. | Answer Dobby from the terminal, chat or MCP. |
| Coach | Coach tunes agent instructions from review data. | Dobby's Coach tunes your agents' instructions from review data. |
| Skills | 25 open-source skills built in. | Dobby comes with 25 open-source skills. |
| Get started heading | Give it one repo and a ticket. | Summon Dobby. Give it one repo and a ticket. |
| Get started label 1 | Paste into your coding agent | Paste this into your coding agent, like Claude Code |
| Get started prompt | (unchanged: `install.agentPrompt`, points the agent at docs/agent-setup.md) | same |
| Get started label 2 | Or install by hand | Or run it yourself in the terminal |

The prompt is built from `install.command` in `site/facts.ts`. "Claude Code" is the harness listed in `facts.ts`.

## Round 2: critique fixes

| Where | Old | New |
|---|---|---|
| Hero lede, **flag for owner** | Nothing merges or deploys until you approve. | Nothing merges or deploys unless you approve it, or your own merge rules allow it. |

Why: the old line was false. `src/presets.ts` has Balanced and Autonomous merge on their own after review (`EVERY_MERGE` is `auto`; only Strict waits for every merge), and the Safety section on the same page shows it. `docs/manual/what-waits.md` says the same. Auto-merge is off after setup until the owner turns it on, which the Safety section still says.

Other copy moves: the "Free · MIT · Public beta" badge stays, the line under the buttons ("Dobby is free. MIT, public beta, built by one person.") is gone, it repeated the badge. "Fake tests" eyebrow became the heading "Tests that can't be faked." Eyebrows removed. Skill author chips now read "by <name>". Nav and footer: the GitHub text link became an icon link; an X icon was added from `social.x` in `facts.ts`.
