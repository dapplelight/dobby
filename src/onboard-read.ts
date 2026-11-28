// What the onboarder reads (config onboard.depth, onboard.maxTurns). Light is the default: the README, the docs, the build manifest and the file tree, or a graphify
// map, in about half the turns the full read took (38 turns and $0.94 a repo on average, from the runs table).
export const ONBOARD_TURNS = 20 // onboard.maxTurns default for the light read; the full read has no cap unless one is set

export const READ_FULL = "Read EVERYTHING that describes the product: every .md file (root, docs/ recursively, apps/*, packages/*), backlog, roadmap, feature audits, plans, briefs, research, CLAUDE.md, AGENTS.md, and every skill in .claude/skills and agent in .claude/agents. For code questions use the graph first: `graphify query \"<question>\"` or graphify-out/GRAPH_REPORT.md (if graphify-out exists), not broad file crawling. Documents and skills you still read in full. Read only; change nothing. Skip node_modules, .worktrees, dist, build."

export const readLight = (turns: number) => `Read only: the README, then the docs folder's file names and the files that look like a backlog, roadmap or plan, CLAUDE.md and AGENTS.md if they exist, the build manifest (whichever exist: package.json scripts, Makefile, pyproject.toml, Cargo.toml, go.mod) to find the exact test and install commands, and the file tree (ls, two levels). If graphify-out exists, read graphify-out/GRAPH_REPORT.md or run \`graphify query "<question>"\` instead of opening code. Do not open source files, lockfiles, skills or agent folders. Change nothing. Skip node_modules, .worktrees, dist, build.${turns > 0 ? ` You have about ${turns} turns: read in a few big steps, then answer.` : ""}`

/** The reading text for a run capped at `turns` (0 = no cap), and that cap, from the config's `onboard` group. */
export function onboardRead(c: { depth?: "light" | "full"; maxTurns?: number } = {}) {
  const light = (c.depth ?? "light") === "light"
  return { depth: light ? "light" : "full", turns: c.maxTurns ?? (light ? ONBOARD_TURNS : 0), reading: (turns: number) => (light ? readLight(turns) : READ_FULL) }
}
