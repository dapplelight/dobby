# Copy suggestions for /v2

Nothing here is applied. The page copy is owner-approved; these are options. Each row: where, current text, suggested text, why.

| # | Where | Current | Suggested | Why |
|---|---|---|---|---|
| 1 | Hero lede | "Local AI agents that turn tickets into tested, reviewed PRs. Nothing merges or deploys unless you approve it, or your own merge rules allow it." | "Local AI agents turn tickets into tested, reviewed pull requests. Nothing merges or deploys without your approval, unless your own merge rules allow it." | Drops the 3-line orphan ("allow it."), says "pull request" once before "PR" is used, moves the exception to the end where it reads as the exception. |
| 2 | Hero window, stage chips | "Pull request" (chip) and "PR" (elsewhere) | Use "Pull request" in headings, "PR" only after it has been said once | One term per idea, fewer jolts for non-developers. |
| 3 | Flow sub | "No done-when? Dobby drafts one, and asks you if the ticket's too vague." | "No \"done when\" line? Dobby drafts one, and asks you if the ticket is too vague." | "done-when" is hyphenated here and "Done when" everywhere else. Pick the two-word form. |
| 4 | Flow sub | "Review findings loop back to the Builder before you see the PR." | "If the review finds a problem, the Builder fixes it before you see the pull request." | Plain verbs instead of "findings loop back". |
| 5 | Ticket sidebar | "Fix rounds  1 of 2" | "Fix attempts  1 of 2" | "Round" reads as a boxing term; "attempts" is what it means. The checked section already says "Two failed fix rounds and it escalates to you", so change both. |
| 6 | Checked sub | "Two failed fix rounds and it escalates to you." | "If two fix attempts fail, it comes to you." | "Escalates" is workplace jargon. |
| 7 | PR timeline | "Verified-by: tests, tester, review (2 rounds)" | "Checked by: tests, Tester, Code Reviewer (2 rounds)" | "Verified-by" is a git trailer name; the visitor sees a role list. |
| 8 | Sandbox sub | "Seatbelt on macOS, bubblewrap on Linux." | "It can't read your keys, reach the network or push code. Built on macOS Seatbelt and Linux bubblewrap." | Leads with what the visitor gets, then names the tools for those who care. |
| 9 | Sandbox terminal | "blocked: Dobby pushes after the checks" | "blocked: Dobby pushes only after the checks pass" | Fuller sentence, same length. |
| 10 | Safety heading | "You tell Dobby what it may merge." | "You decide what Dobby may merge." | Shorter, matches the hero's "Keep the decisions". |
| 11 | Safety fine print | "Auto-merge stays off after setup until you turn it on." | "Auto-merge is off after setup. You turn it on." | Two short sentences, less passive. |
| 12 | Plan heading | "Dobby runs on the AI subscription you already pay for." | keep | Good as is. Only the sub could change: "Checks usage before every run and throttles at your limit." -> "Dobby checks your usage before every run and slows down at the limit you set." |
| 13 | Plan chart | "60% · your limit" | "60% · the limit you set" | Makes clear it is a setting. |
| 14 | Anywhere heading | "Answer Dobby from the terminal, chat or MCP." | "Answer Dobby from your terminal, chat app or MCP client." | "MCP" is unexplained; "client" hints it is a tool you already use. |
| 15 | Coach heading | "Dobby's Coach tunes your agents' instructions from review data." | "Coach learns from your reviews and proposes one rule a night." | The roster already says "Proposes one rule a night". Avoids "tunes" and "review data". |
| 16 | Coach card | "Seen: 3 changes sent back in 7 days with no empty or error test." | "Seen: 3 changes sent back this week for missing empty-case and error-case tests." | Same fact, no "no ... or ... test" double negative. |
| 17 | More list | "Fixes its own red CI" / "And replies to review comments." | "Fixes its own failing checks" / "And replies to review comments." | "red CI" is slang. |
| 18 | More list | "Ticket dependencies  --after 94" | "Ticket dependencies  Start one after another with --after 94" | The flag alone says nothing to a first-time reader. |
| 19 | Skills | "Written by open-source authors, credited on each one. Pinned to the commit they came from." | "Written by open-source authors and credited on each one. Each is pinned to the version it was taken from." | "Commit" assumes git vocabulary. |
| 20 | Close steps | "Configure  repos, merge policy, usage budget" | "Set it up  pick repos, merge rules, usage budget" | "Merge policy" and "merge rules" are both used; use "merge rules" as in the hero. |
| 21 | Close req | "Needs macOS or Linux, Node 24, the GitHub CLI and a Claude Code plan or an API key." | keep | Clear. |
| 22 | Close req | "Dashboard v1 included: dobby add dashboard. A better v2 is coming soon." | "Dashboard included: dobby add dashboard. A new version is coming." | "v1 / v2" collides with the /v2 page name in people's heads; "coming soon" is filler. |
| 23 | Nav | "Review" (links to #checked) | "Checks" | The section is about tests and checks; "Review" is also an agent name. |

Terms to keep consistent across the page: "pull request" (first use) then "PR"; "done when" (no hyphen); "merge rules" (not "merge policy"); "fix attempts" (not "rounds").
