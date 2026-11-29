// Fewer review rounds (#1788): what the builder is told before the reviewer reads its diff, and the first-review pass rate.
//  builderChecklist: the repo's REVIEW.md rules and the past-miss checks this diff triggers, in the build prompt.
//  selfCheck: one short pass over the finished diff before the PR opens.
//  fixRoundScope findings: a fix round gets the findings and the files they name, not the whole PR.
// Text and git reads only: no AI calls here. All of it is off by default (src/app-defaults.ts).
import { baseRules } from "./reviewer/guardrails.ts"
import { checksFor, pickChecks } from "./misses.ts"
import type { Settings } from "./reviewer/settings.ts"
import type { DB } from "./db.ts"

type Run = (cmd: string, args: string[], cwd?: string) => { ok: boolean; out: string }
type Set = Pick<Settings, "rulesFrom" | "reviewFile" | "reviewFileFallback" | "reviewFileMaxChars" | "checkTriggers" | "untriggeredChecks" | "maxChecksPerReview" | "traceMisses">

/**
 * The builder's checklist: the REVIEW.md rules as the base branch has them (same read as the reviewer's) and the past-miss checks that fire on this diff.
 * `diff` is the work on the branch so far (empty on a first build); the ticket's own words also trigger a check, as added lines. "" when there is nothing.
 * Does not count a check as fired: only a review does.
 */
export function checklistSection(o: { db: DB; run: Run; wt: string; base: string; slug: string; files: string[]; diff: string; ticketText: string; set: Set }): string {
  const rules = baseRules(o.run, o.wt, o.base, o.files, o.set)
  const added = o.ticketText
    .split("\n")
    .map((l) => `+${l}`)
    .join("\n")
  const checks = o.set.traceMisses ? pickChecks(checksFor(o.db, o.slug), o.files, `${o.diff}\n${added}`, o.set) : []
  if (!rules && !checks.length) return ""
  const list = checks.length
    ? `CHECKS FROM PAST MISSES (bugs that slipped past earlier reviews of this repo; make sure your diff does not bring each one back):\n${checks.map((c) => `- ${c.text}`).join("\n")}`
    : ""
  return `\n\nREVIEW CHECKLIST (the reviewer judges your diff by this; satisfy it before you finish):\n${[rules, list].filter(Boolean).join("\n\n")}`
}

/** The one short pass over the diff before the PR opens (selfCheck). Sent into the builder's own session, so it knows what it wrote. */
export const selfCheckAsk = (base: string, checklist: string) =>
  `SELF-CHECK before the PR opens. One short pass, no new features: read your full diff (git diff origin/${base}...HEAD) once and look only for (1) edge cases the change misses: empty, missing, zero, very large, repeated or concurrent input, (2) error handling: a failure that is swallowed, not reported, or leaves half-done state, (3) missing tests: a new branch or behaviour with no test that would fail if it broke. Fix what you find in the code, add the missing tests, run the verify command, and commit. Change nothing that is not one of these three. If nothing is wrong, change nothing.${checklist}\nEnd with one line: SELF-CHECK: <what you fixed, or "nothing found">.`

/** The files a fix ticket's findings name. The findings are the done-when lines fixReview writes (openFindings): `- [severity] <path>:<line> ...`, `- <path>:<line|?> ...` for a thread, and `- <path>:<line> [severity] ...` for one applied finding. */
export const findingFiles = (doneWhen: string | null): string[] => [...new Set([...(doneWhen ?? "").matchAll(/^- (?:\[\w+\] )?(\S+?):(?:\d+|\?)\s/gm)].map((m) => m[1]))]

/** The build-prompt section of a fix round with fixRoundScope findings: only the findings (already in DONE WHEN) and the files they touch. "" when the findings name no file. */
export function fixScopeSection(doneWhen: string | null): string {
  const files = findingFiles(doneWhen)
  return files.length
    ? `\n\nFIX ROUND SCOPE (fixRoundScope findings): fix only the findings listed in DONE WHEN, in these files: ${files.join(", ")}.\nOpen another file only when a fix needs it. Do not review, refactor or extend the rest of the PR: the re-review reads your new commits and checks each finding.`
    : ""
}

/** First-review pass rate of one repo over `days`: of the PRs whose first pass-or-fail review fell in the window, how many passed. */
export function firstReviewRate(db: DB, repo: string, days = 14, now = Date.now()) {
  const since = new Date(now - days * 86_400_000).toISOString()
  const rows = db.prepare("SELECT verdict, MIN(at) at FROM reviews WHERE repo=? AND verdict IN ('pass','fail') GROUP BY pr HAVING MIN(at)>=?").all(repo, since) as { verdict: string }[]
  const passed = rows.filter((r) => r.verdict === "pass").length
  return { prs: rows.length, passed, pct: rows.length ? Math.round((100 * passed) / rows.length) : 0 }
}

export const firstReviewLine = (project: string, verdict: string, r: ReturnType<typeof firstReviewRate>, days = 14) =>
  `first review ${verdict} · ${project}: ${r.pct}% of PRs pass the first review (${r.passed} of ${r.prs}, last ${days} days)`
