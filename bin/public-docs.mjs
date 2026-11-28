// Public manual (#2489): the public repo has no dashboard, so its manual says nothing about one. The private manual in docs/manual keeps every
// mention (the dashboard code is still in the repo); the public cut rewrites the pages with the edits below and rebuilds llms.txt and llms-full.txt.
// An edit is [exact text, replacement]; a text that is no longer there throws, so a reworded source line fails the test instead of leaking a
// dashboard sentence into the public repo. stats.md keeps the names and meanings of the fields that are really sent.
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { llmsFiles } from "../src/docs.ts"

const BACKGROUND = "| `dashboard` | Always. The dashboard at `http://127.0.0.1:4710`. |\n"
/** Every edit, by page name. A `{ section }` edit deletes that heading and everything under it up to the next "## " heading. */
export const EDITS = {
  "agent-setup": [
    ["`dobby status` and the dashboard show this checklist", "`dobby status` shows this checklist"],
    ["Recommend the terminal and the dashboard; offer", "Recommend the terminal; offer"],
  ],
  "answer-what-waits": [
    ["from the terminal, the dashboard, Discord or Claude.", "from the terminal, Discord or Claude."],
    ["Everything that waits is in Needs you on the dashboard's Home page. Each row has its actions on it.", "Everything that waits is in `dobby inbox`."],
    ["| Dashboard | Merge, deploy, decline and retry wait 8 seconds with an Undo. |\n", ""],
  ],
  "background-jobs": [[BACKGROUND, ""]],
  cli: [
    ["| `dashboard [--port 4710] [--host 127.0.0.1]` | local web dashboard (auto-refresh); makes DASHBOARD_TOKEN in secrets.env on first start |\n", ""],
    ["`add discord\\|slack\\|telegram\\|dashboard\\|jobs` | switch on an add-on: Discord, Slack or Telegram (beta) buttons, the local dashboard job, or all six background jobs |", "`add discord\\|slack\\|telegram\\|jobs` | switch on an add-on: Discord, Slack or Telegram (beta) buttons, or the background jobs |"],
    ["; --http prints the command for the dashboard's /mcp instead", ""],
    ["| the six background jobs (launchd", "| the background jobs (launchd"],
    [/\| `dashboard (link|--tunnel|open)[^\n]*\n/g, ""],
  ],
  config: [
    ["; the dashboard's Settings page does the same.", "."],
    [/\| `paths\.dashboardDist`[^\n]*\n/, ""],
    ["the rest is on the dashboard (default 15", "the rest is in `dobby brief` (default 15"],
    [" or on the dashboard settings page.", "."],
    ["(dashboard Home, `dobby parked`)", "(`dobby parked`)"],
    ["status, the dashboard queue and the chat show", "status and the chat show"],
    ["(`dobby trace <id>`, the dashboard ticket page)", "(`dobby trace <id>`)"],
    [{ section: "## dashboard" }, ""],
    ["(CLI, MCP, dashboard) looks at", "(CLI or MCP) looks at"],
    ["shows on the dashboard's Home page (arms, tickets per arm) and, on Mondays, as one line in the summary; both use", "shows, on Mondays, as one line in the summary, which uses"],
  ],
  experiments: [["a watch never touches the dashboard card or the Monday line.", "a watch never touches the Monday line."], ["The dashboard's Home page has an Experiments card for each running experiment: its arms, the tickets in each, and one headline number, the difference from the first arm. On Mondays", "On Mondays"]],
  "fresh-install-test": [
    [", build one ticket to a pull request and open the dashboard.\"", " and build one ticket to a pull request.\""],
    ["9. The dashboard starts on port 4793 and `/auth` signs in with the saved token. The token is never printed.\n", ""],
  ],
  glossary: [["you meet in the dashboard, the terminal and these docs", "you meet in the terminal and these docs"]],
  "how-it-works": [[" The dashboard's ticket page shows the same trace.", ""]],
  "install-linux": [[{ section: "## Open the dashboard from your laptop" }, ""]],
  mcp: [
    ["`dobby status` and the dashboard show it.", "`dobby status` shows it."],
    ["`status`, `inbox`, `parked`, `limits`, `list`, `show`, `job`, `cost`, `scoreboard`, `reviewers`, `gates`, `guard-report`, `receipt`, `pauses`, `drain`, `overspend`, `stats-report`, `listen`, `start`, `dashboard`, `mcp`", "`status`, `inbox`, `parked`, `limits`, `list`, `show`, `job`, `cost`, `scoreboard`, `reviewers`, `gates`, `guard-report`, `receipt`, `pauses`, `drain`, `overspend`, `stats-report`, `listen`, `start`, `mcp`"],
    ["The inbox card has the same buttons as the dashboard home;", "The inbox card has a button for each action;"],
    ["| `dashboard` | Terminal only: it starts a web server that keeps running | no |\n", ""],
    [" Over HTTP, merge, deploy, approve, decline and cancel always wait in Needs you.\n\n</details>\n\n<details>\n<summary>Connect over HTTPS from a phone or remote Claude</summary>\n\nThe dashboard serves the same tools at `/mcp`. Export `DASHBOARD_TOKEN` from your secrets file first.\n\n```bash title=\"Terminal\"\ndobby add mcp --http --url <tunnel address>\n```\n\nOver HTTP, merge, deploy, approve, decline and cancel always wait in Needs you.\n\n</details>", "\n\n</details>"],
  ],
  pacing: [[" The dashboard calls it Stop at.", ""]],
  requirements: [["Optional: Discord for buttons and briefs, Tailscale for the dashboard on a phone, graphify", "Optional: Discord for buttons and briefs, graphify"]],
  roles: [["The Team page in the dashboard shows the same rules. ", ""]],
  "safety-categories": [[" or the Merge button on the dashboard.", "."]],
  skills: [["Edit the role on the dashboard's Team page (your copy lives in the config folder and survives upgrades), or point", "Edit your copy of the role (it lives in the config folder and survives upgrades), or point"]],
  stats: [["- The Settings page in the dashboard has the same two switches.\n", ""]],
  telegram: [["idea cards stay on the dashboard.", "idea cards stay out of Telegram."]],
  troubleshooting: [
    ["or the background jobs or dashboard do not run.", "or the background jobs do not run."],
    ["not loaded: dashboard\n", "not loaded: tick\n"],
    [{ section: "## The dashboard does not load" }, ""],
  ],
  "what-waits": [["Needs you on the dashboard, and `#needs-you` in Discord.", "`dobby inbox`, and `#needs-you` in Discord."]],
  "write-a-ticket": [[" or on the dashboard Settings page,", ","]],
}

/** Apply one page's edits to its text. Throws when an edit finds nothing. */
export function edit(name, text) {
  for (const [from, to] of EDITS[name] ?? []) {
    if (from.section) {
      const i = text.indexOf(`\n${from.section}\n`)
      if (i < 0) throw new Error(`public docs: ${name}.md has no ${from.section}`)
      const j = text.indexOf("\n## ", i + 1)
      text = text.slice(0, i) + (j < 0 ? "\n" : text.slice(j))
    } else if (from instanceof RegExp) {
      if (text.search(from) < 0) throw new Error(`public docs: ${name}.md has nothing for ${from}`)
      text = text.replace(from, to)
    } else {
      if (!text.includes(from)) throw new Error(`public docs: ${name}.md no longer has: ${from.slice(0, 80)}`)
      text = text.replace(from, to)
    }
  }
  return text
}

/** Rewrite docs/manual in the tree `dir` (dashboard.md is already left out) and rebuild docs/llms.txt and docs/llms-full.txt from it. */
export function publicDocs(dir) {
  const manual = `${join(dir, "docs", "manual")}/`
  if (!existsSync(manual)) return // a tree with no manual (a test fixture)
  for (const name of Object.keys(EDITS)) {
    const f = `${manual}${name}.md`
    writeFileSync(f, edit(name, readFileSync(f, "utf8")))
  }
  const { llms, full } = llmsFiles(manual)
  writeFileSync(join(dir, "docs", "llms.txt"), llms)
  writeFileSync(join(dir, "docs", "llms-full.txt"), full)
}
