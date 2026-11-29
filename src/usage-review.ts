// Weekly usage review (config usageReport.review, default off): one Sonnet run reads `dobby usage --drain` and `--overspend` and sends the owner each item
// with its cost, why and one proposed fix. Nothing is filed or changed until the owner taps the button (applyUsageFix).
import { randomBytes } from "node:crypto"
import { config, zoned, zonedDay } from "./config.ts"
import { configSetText } from "./config-edit.ts"
import { kvGet, kvSet, type DB } from "./db.ts"
import { claude, loadProjects, ROOT, usageKind } from "./lib.ts"
import { clip, notify } from "./notify.ts"
import { paused } from "./pause.ts"
import { addTicketText } from "./actions.ts"
import { drain, U, usd } from "./usage-drain.ts"
import { overspend } from "./usage-overspend.ts"

export type Fix = { kind: "ticket" | "experiment"; project: string; title: string; done_when?: string } | { kind: "config"; key: string; value: unknown }
type Item = { item: string; cost: string; why: string; fix: Fix }

const PROMPT = `You review the owner's Claude usage for the past week. Below are two reports, "drain" (spend that bought nothing) and "overspend" (spend above what the setup says it should be). For each real problem in them (skip rows that are small or look normal), write one JSON line, dearest first:
{"item":"<what happened, naming the ticket or session>","cost":"$<amount from the report>","why":"<one plain sentence: the cause>","fix":<one proposed fix>}
A fix is exactly one of: {"kind":"ticket","project":"<one of the projects below>","title":"<ticket title>","done_when":"<how to tell it is fixed>"}, {"kind":"config","key":"<a dobby config key>","value":<the new value>}, {"kind":"experiment","project":"<one of the projects below>","title":"<what to compare>","done_when":"<the measurement that decides it>"}.
Use only numbers that are in the reports. Output only the JSON lines, at most {limit}. No text around them.`

/** Once per configured day (usageReport.review.day, default Monday) from its hour (default 9). */
export const reviewDue = (db: DB, now = Date.now()) => {
  const r = config().usageReport?.review,
    z = zoned(now)
  return r?.enabled === true && z.getUTCDay() === (r.day ?? 1) && z.getUTCHours() >= (r.hour ?? 9) && kvGet(db, "usage-review:last") !== zonedDay(now) && !paused(db, { kind: "planning" })
}

const describe = (f: Fix) =>
  f.kind === "config" ? `set ${f.key} to ${JSON.stringify(f.value)}` : `${f.kind === "experiment" ? "file an experiment ticket" : "file a ticket"} in ${f.project}: ${f.title}`
/** The model's JSON lines that are whole items; a ticket for a project Dobby does not know is dropped. */
export const parseItems = (text: string): Item[] =>
  text.split("\n").flatMap((l) => {
    try {
      const i = JSON.parse(l.trim()) as Item,
        f = i.fix
      const ok =
        [i.item, i.cost, i.why].every((s) => typeof s === "string" && s) &&
        (f?.kind === "config"
          ? typeof f.key === "string" && "value" in f
          : ["ticket", "experiment"].includes(f?.kind) && typeof (f as { title?: string }).title === "string" && !!loadProjects()[(f as { project: string }).project])
      return ok ? [i] : []
    } catch {
      return []
    }
  })

export async function usageReview(db: DB, d: { ask: typeof claude; say: typeof notify } = { ask: claude, say: notify }): Promise<string> {
  kvSet(db, "usage-review:last", zonedDay()) // once a day even when the run fails
  const days = U().days,
    cap = config().usageReport?.review?.capUsd ?? 1
  const prompt = `${PROMPT.replace("{limit}", String(U().limit))}\nProjects: ${Object.keys(loadProjects()).join(", ") || "none"}\n\nDRAIN\n${await drain(db, days)}\n\nOVERSPEND\n${overspend(db, days)}`
  const res = await d.ask(db, {
    project: config().selfProject ?? "dobby",
    kind: "usage-review",
    model: "sonnet",
    cwd: ROOT,
    prompt,
    args: ["--setting-sources", "project", "--tools", "", "--max-budget-usd", String(cap)],
  })
  if (!res.ok) return `usage review: failed, ${res.reason}`
  const cost = (db.prepare("SELECT cost_usd c FROM runs WHERE kind='usage-review' ORDER BY id DESC LIMIT 1").get() as { c: number | null } | undefined)?.c ?? 0
  const items = parseItems(res.text).slice(0, U().limit)
  await d.say(
    `📊 Weekly usage review: ${items.length ? `${items.length} item${items.length > 1 ? "s" : ""}, each with a fix you can apply or ignore.` : "nothing worth a fix this week."}\nThis review cost ${usd(cost)} (cap ${usd(cap)}${cost > cap ? ", over it" : ""}). Nothing is filed or changed until you tap.`,
    fetch,
    undefined,
    { kind: usageKind() },
  )
  for (const i of items) {
    const key = randomBytes(6).toString("hex")
    kvSet(db, `usagefix:${key}`, JSON.stringify(i.fix))
    await d.say(
      `🟡 Needs you · usage: ${clip(i.item, 200)}\nCost: ${clip(i.cost, 20)}\nWhy: ${clip(i.why, 300)}\nProposed: ${clip(describe(i.fix), 300)}`,
      fetch,
      [{ text: "✅ Apply", data: `usagefix ${key}` }],
      { kind: usageKind() },
    )
  }
  return `usage review: ${items.length} items, ${usd(cost)}`
}

/** The owner's tap on an item's button. */
export async function applyUsageFix(db: DB, key: string, file?: string): Promise<string> {
  // file: a test's private config
  const row = kvGet(db, `usagefix:${key}`)
  if (!row) return "That fix was already applied or is gone."
  kvSet(db, `usagefix:${key}`, null)
  const f = JSON.parse(row) as Fix
  try {
    if (f.kind === "config") return configSetText({ key: f.key, value: f.value }, { file })
    return await addTicketText(db, { project: f.project, title: f.kind === "experiment" ? `Experiment: ${f.title}` : f.title, done_when: f.done_when })
  } catch (e) {
    kvSet(db, `usagefix:${key}`, row) // the tap failed: the button still works once the cause is gone
    return `Couldn't apply it (${(e as Error).message}): ${describe(f)}`
  }
}
