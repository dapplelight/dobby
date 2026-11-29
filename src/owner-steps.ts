// Owner steps (triage.ownerSteps): before a ticket's build, parts of its done rule that only a person can do
// (a real device test, an APK or store build, a playtest, a deploy, an outside account) move into an
// "Owner steps after merge" list. The Builder still sees them (to write the script or doc that makes them easy);
// the Tester judges only the rest. Before this, such parts failed every build the same way and the ticket waited until
// the owner moved them out by hand ("run on the owner's Mac", an Owner's hint), after which the next build shipped.
// Jev per part (only when the project's jev is on), fallback "keep": any doubt leaves the part for the Tester as before.
// No word rules: a part that only mentions the owner, a phone or a manual step usually asks for code (words moved 4 of 80 clean tickets).
import { ask } from "./jev.ts"

export const OWNER_STEPS = "Owner steps after merge (Dobby does not check these):"
const RETRY = /\nLast try failed (?:testing|QA):/
const QUESTION =
  "Below is ONE requirement from a coding ticket. Decide what proving THIS requirement needs. code = writing or changing code, scripts, config, tests or docs in the repo, which a coding agent can do and prove with tests. person = the requirement itself is an act a person must perform outside the repo: run the app on a real phone or device and observe it, build and inspect an APK, run a playtest, deploy, or use an outside account. A requirement that only mentions the owner, a phone or a later manual step, but asks for code or docs, is code."
// ponytail: 0.9, under Dobby's usual 0.95. On real parts, person-steps scored 0.82-1.00 and code parts at most 0.62. A wrong move is visible (listed as an owner step in the PR), not silent. Raise it if code parts show up there.
const FLOOR = 0.9

/** The done rule's parts: one per line, and one per inline number ("1. ... 2. ...", most rules are one long line). Empty parts dropped. */
const parts = (doneWhen: string) =>
  doneWhen
    .split(/\n|\s(?=\(?\d{1,2}[.)]\s)/)
    .map((l) => l.trim())
    .filter(Boolean)

/** The done rule the Tester judges: without the owner steps (a retry note after them stays). */
export const forTester = (doneWhen: string) => {
  const i = doneWhen.indexOf(OWNER_STEPS)
  if (i < 0) return doneWhen
  const retry = doneWhen.slice(i).search(RETRY)
  return (doneWhen.slice(0, i) + (retry >= 0 ? doneWhen.slice(i + retry) : "")).trim()
}

/** Split a done rule. Null when nothing moves, or when every part would move (nothing left to build: that needs a person, not a rewrite). */
export async function ownerSteps(doneWhen: string, useJev = false, fetcher?: typeof fetch): Promise<{ doneWhen: string; moved: string[] } | null> {
  if (!useJev || doneWhen.includes(OWNER_STEPS)) return null
  const r = doneWhen.search(RETRY),
    body = r >= 0 ? doneWhen.slice(0, r) : doneWhen,
    tail = r >= 0 ? doneWhen.slice(r) : ""
  const ps = parts(body)
  if (ps.length < 2) return null
  const person = await Promise.all(
    ps.map(async (p) => (await ask(p, { where: { type: "choice", question: QUESTION, options: ["code", "person"], fallback: "keep" } }, fetcher, FLOOR)).where.value === "person"),
  )
  const moved = ps.filter((_, i) => person[i]),
    kept = ps.filter((_, i) => !person[i])
  if (!moved.length || !kept.length) return null
  return { doneWhen: `${kept.join("\n")}\n${OWNER_STEPS}\n${moved.map((m) => `- ${m.replace(/^[-*]\s*/, "")}`).join("\n")}${tail}`, moved }
}
