// Needs-a-person check (triage.needsPerson): before a ticket's first build, find work no builder alone can finish, because it needs a person
// (an answer, a device, an account) or a tool that is not installed. Rules on the ticket's words first; then Jev on the title and done rule
// (only when the project's jev is on) with the fallback "build". Never a model run of Dobby's own, so it costs no plan tokens.
import { ask } from "./jev.ts"

/** What toOwner writes after "needs you: " in the note; the dashboard turns it back into the question row. */
export const NEEDS_PERSON_PREFIX = "before a build: "

export type Need = { needs: boolean; reason: string; by: "rules" | "jev" | "none" }

/** Words that say a person is needed, each with the reason the owner reads. The first match wins. */
const RULES: [RegExp, (m: RegExpMatchArray) => string][] = [
  [/\b(?:CA|certificate authority|signing) (?:cert\w*|key)\b/i, () => "needs a certificate or key only you have"],
  [/\b(?:real|physical) (?:phone|device|iphone|android|handset|tablet)\b|\bperson (?:watching|holding|with)\b/i, () => "needs a person with a real phone"],
  [/\b(?:owner'?s|your|a paid|an existing) (?:\w+ )?(?:account|login|credentials?)\b/i, () => "needs an account only you have"],
  [/\b(?:needs?|waiting (?:on|for)|blocked on)\b[^.\n]{0,40}\b(?:owner|your)\b[^.\n]{0,20}\b(?:answer|decision|call|yes|approval|sign-?off)\b/i, () => "needs your answer or decision"],
  [/\b(?:groom|grooming)\b[^.\n]{0,20}\b(?:board|backlog)\b|\b(?:board|backlog) grooming\b/i, () => "needs the board groomed by a person"],
  [/\bmock-?ups?\b[^.\n]{0,20}\b(?:from|by) (?:the )?(?:owner|designer|you)\b|\b(?:owner|designer)'?s? mock-?ups?\b/i, () => "needs design mocks from a person"],
  [/\b(?:needs?|requires?|waiting (?:on|for))\s+([A-Za-z][\w.+-]*(?: [A-Za-z][\w.+-]*)?)\s+(?:to be\s+)?installed\b/i, (m) => `needs ${m[1]} installed`],
]

/** The reason a ticket's words give for needing a person, or "" (no network). */
export function needsPersonRules(title: string, doneWhen = ""): string {
  const text = `${title}\n${doneWhen}`
  for (const [re, why] of RULES) {
    const m = text.match(re)
    if (m) return why(m)
  }
  return ""
}

/** Rules first, then Jev (useJev: the project allows it). Any doubt or failure is "build": the ticket goes on to a builder as before. */
export async function needsPerson(title: string, doneWhen: string, useJev = false, fetcher?: typeof fetch): Promise<Need> {
  const rule = needsPersonRules(title, doneWhen)
  if (rule) return { needs: true, reason: rule, by: "rules" }
  if (!useJev) return { needs: false, reason: "", by: "none" }
  const a = await ask(
    `Ticket: ${title}\nDone when: ${doneWhen}`,
    {
      need: {
        type: "choice",
        question:
          "Can a coding agent working alone in the repo finish this ticket? build = yes. person = it needs a person: an answer, a real device, an account or certificate only the owner has. tool = it needs a tool or program that is not installed.",
        options: ["build", "person", "tool"],
        fallback: "build",
      },
    },
    fetcher,
  )
  const v = a.need.value as string
  return v === "person"
    ? { needs: true, reason: "needs a person (an answer, a device or an account)", by: "jev" }
    : v === "tool"
      ? { needs: true, reason: "needs a tool that is not installed", by: "jev" }
      : { needs: false, reason: "", by: a.need.fromJev ? "jev" : "none" }
}
