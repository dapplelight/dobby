// The chat messages that need more than one line of code (docs/audits/2026-11-22-chat-messages.md): fix rounds, the builder's BLOCKED
// question, the Shipped post and its Live tick, the pinned live board, and the morning brief's line limit. Same text on every platform.
import type { DB } from "../db.ts"
import { chatSetting, zoned } from "../config.ts"
import { kv, setKv } from "./common.ts"
import { clip, shortTitle } from "../notify.ts"
import type { Buttons } from "../notify.ts"

// ---- titles ---------------------------------------------------------------------------
/** A title for chat: the whole title (no cut at a colon), cut at a word near 80 characters; no words at all = "a <app> ticket". */
export const chatTitle = (project: string, title: string) => {
  const t = shortTitle(title)
  return /[A-Za-z]{2}/.test(t) ? t : `a ${project} ticket`
}
const lowerFirst = (s: string) => (/^[A-Z][a-z]/.test(s) ? s[0].toLowerCase() + s.slice(1) : s)
/** What the status line says the Engineer is doing: "adding the sign-in screen" from "Add the sign-in screen". */
export const doing = (title: string, max = 60) => clip(lowerFirst(shortTitle(title)) || "the change", max)

/** Commentary never names a setting or a local address: a localhost URL reads "the app". */
export const plainChat = (text: string) => text.replace(/\bhttps?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d+)?[^\s,;)]*/g, "the app")

// ---- fix rounds -----------------------------------------------------------------------
/** How many review findings a fix ticket carries: one "- " line each in its done-when. */
export const findingsCount = (doneWhen: string) => doneWhen.split("\n").filter((l) => /^- \S/.test(l)).length
const fixes = (n: number) => (n ? `${n} fix${n === 1 ? "" : "es"}` : "some fixes")
export const fixStartText = (n: number, round: number, of = 2) => `Review asked for ${fixes(n)}. Fixing them now (round ${round} of ${of}).`
export const fixDoneText = (n: number) => `Review asked for ${fixes(n)}. ${n ? `Fixed ${n} of ${n}` : "Fixed them"}, back in review.`

type Tk = { id: number; project: string; title: string; branch?: string | null; onto?: string | null }
/** The ticket a fix ticket works for: the one whose branch it pushes to (onto). Null for a ticket that is not a fix round, or when that ticket is gone. */
export function parentTicket(db: DB, t: { id: number; onto?: string | null }): Tk | null {
  if (!t.onto) return null
  const byBranch = db.prepare("SELECT id, project, title, branch FROM tickets WHERE branch=? AND onto IS NULL AND id!=? ORDER BY id DESC LIMIT 1").get(t.onto, t.id) as Tk | undefined
  const id = Number(t.onto.match(/^(?:dobby|foreman)\/(\d+)$/)?.[1])
  return byBranch ?? ((id && id !== t.id ? db.prepare("SELECT id, project, title, branch FROM tickets WHERE id=?").get(id) : undefined) as Tk | undefined) ?? null
}
/** The newest fix ticket on a ticket's branch: its findings count, for the round message (0 when none is found). */
export function roundFindings(db: DB, parent: { id: number; branch?: string | null }): number {
  const row = db.prepare("SELECT done_when FROM tickets WHERE onto=? ORDER BY id DESC LIMIT 1").get(parent.branch ?? `dobby/${parent.id}`) as { done_when: string } | undefined
  return row ? findingsCount(row.done_when) : 0
}

// ---- builder BLOCKED ------------------------------------------------------------------
export const BLOCKED_FALLBACK = "The Engineer stopped and did not say clearly why. Try again or drop it?"
/**
 * The builder's BLOCKED text as one plain question (at most 200 characters, ends in "?"): its own question when it asked one, else its
 * first sentence and "Try again or drop it?". Paths, code and ticket numbers make it unreadable on a phone: the fallback then.
 */
export function blockedQuestion(text: string): string {
  const body = text
    .replace(/^\W*BLOCKED:\s*/i, "")
    .replace(/\s+/g, " ")
    .trim()
  const ok = (s: string) => s.length >= 8 && !/[`{}<>]|\b[\w.-]+\/[\w./-]+|\b\w+\.(?:tsx?|jsx?|json|md|py|sql)\b|#\d+/.test(s)
  const asked = body.match(/[^.?!]*\?/)?.[0].trim()
  if (asked && ok(asked) && asked.length <= 200) return asked
  const first = body.match(/^[^.?!]+/)?.[0].trim() ?? ""
  const q = `${first}. Try again or drop it?`
  return first && ok(first) && q.length <= 200 ? q : BLOCKED_FALLBACK
}
/** The #needs-you card for a builder's BLOCKED answer: plain question, Try again / Drop it / Open ticket. `link` = the dashboard's ticket page, when there is one. */
export function blockedCard(t: { id: number; project: string; title: string }, blocked: string, link?: string, repeated = false): { text: string; buttons: Buttons } {
  // Same reason twice in a row (noteBlocked n >= 2): a rebuild won't help, so no Try again; the owner edits the ticket (link to /t/<id>?edit=1) or drops it.
  if (repeated) {
    const q = blockedQuestion(blocked).replace(/\s*Try again or drop it\?$/, "") || ""
    return {
      text: `🟡 Needs you · ${t.project} · ${chatTitle(t.project, t.title)}\n${q ? `${q} ` : ""}The Engineer is stuck on the same thing again, so another try will not help. Edit the ticket to clear it up, or drop it?`,
      buttons: [...(link ? [{ text: "Edit ticket", data: "", url: `${link}?edit=1` }] : []), { text: "Drop it", data: `decline ${t.id}` }],
    }
  }
  return {
    text: `🟡 Needs you · ${t.project} · ${chatTitle(t.project, t.title)}\n${blockedQuestion(blocked)}`,
    buttons: [{ text: "Try again", data: `queue ${t.id}` }, { text: "Drop it", data: `decline ${t.id}` }, ...(link ? [{ text: "Open ticket", data: "", url: link }] : [])],
  }
}

/** The #needs-you card when the builder needs files outside the repo (blockedRouting): the exact paths (at most 5), "Commit them" (queue again once committed), Drop it, Open ticket. Paths are allowed here only. */
export function outsideFilesCard(t: { id: number; project: string; title: string }, paths: string[], link?: string): { text: string; buttons: Buttons } {
  const more = paths.length - 5
  return {
    text: [
      `🟡 Needs you · ${t.project} · ${chatTitle(t.project, t.title)}`,
      "The Engineer needs files that sit outside the repo, and it can't reach them:",
      ...paths.slice(0, 5).map((p) => `\`${clip(p, 160)}\``),
      ...(more > 0 ? [`and ${more} more`] : []),
      "Copy them into the repo and commit them, then tap “Commit them” to try again.",
    ].join("\n"),
    buttons: [{ text: "Commit them", data: `queue ${t.id}` }, { text: "Drop it", data: `decline ${t.id}` }, ...(link ? [{ text: "Open ticket", data: "", url: link }] : [])],
  }
}

// ---- Shipped and Live -----------------------------------------------------------------
const money = (usd: number) => `$${usd.toFixed(2)}`
const took = (ms: number) => {
  const m = Math.max(1, Math.round(ms / 60_000))
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ""}`
}
/** The facts under a Shipped post: review fixes (findings fixed by fix rounds on its branch), work time and cost of its runs and theirs. */
export function shippedStats(db: DB, id: number): { fixes: number; ms: number; usd: number } {
  const t = db.prepare("SELECT branch FROM tickets WHERE id=?").get(id) as { branch: string | null } | undefined
  const fx = db.prepare("SELECT id, done_when FROM tickets WHERE onto=? AND status='shipped'").all(t?.branch ?? `dobby/${id}`) as { id: number; done_when: string }[]
  const ids = [id, ...fx.map((f) => f.id)]
  const r = db.prepare(`SELECT COALESCE(SUM(duration_ms),0) ms, COALESCE(SUM(cost_usd),0) usd FROM runs WHERE ticket IN (${ids.map(() => "?").join(",")})`).get(...ids) as { ms: number; usd: number }
  return { fixes: fx.reduce((n, f) => n + findingsCount(f.done_when), 0), ms: r.ms, usd: r.usd }
}
/** "✅ Shipped · app · title", what changed in a sentence or two, then "3 review fixes · 42 min · $1.20 · [PR](url)" (parts with nothing to say are left out). */
export function shippedText(o: { project: string; title: string; summary?: string | null; url?: string | null; stats?: { fixes: number; ms: number; usd: number } }): string {
  const s = o.stats
  const facts = [s?.fixes ? `${s.fixes} review fix${s.fixes === 1 ? "" : "es"}` : "", s?.ms ? took(s.ms) : "", s && s.usd >= 0.005 ? money(s.usd) : "", o.url ? `[PR](${o.url})` : ""].filter(Boolean)
  const summary = clip((o.summary ?? "").replace(/\s+/g, " ").trim(), 400)
  return [`✅ Shipped · ${o.project} · ${chatTitle(o.project, o.title)}`, summary, facts.join(" · ")].filter(Boolean).join("\n")
}
type Pending = { key: string; text: string }
const LIVE = (project: string) => `chat:live:${project}`
/**
 * Post a Shipped message to the project's releases channel (quiet: no ping), as one message per key, and remember it so the next deploy can add
 * "Live ✓" to it (chat.deployedPost off). `send` posts when chat is not set up or messages are held (notify's own pause and digest rules).
 */
type Chat = { chat?: DB | null; upsert?: (db: DB, key: string, e: { kind: "shipped"; project: string }, text: string) => Promise<string> }
const chatOf = async (o: Chat) => {
  const { chatOn, platform } = await import("./platform.ts")
  return { cdb: o.chat !== undefined ? o.chat : chatOn(), upsert: o.upsert ?? (await platform()).upsert }
}
export async function postShipped(db: DB, project: string, key: string, text: string, send: (text: string) => Promise<unknown>, o: Chat = {}): Promise<void> {
  const { cdb, upsert } = await chatOf(o)
  const { config } = await import("../config.ts"),
    { paused } = await import("../pause.ts"),
    { redact } = await import("../notify.ts")
  if (!cdb || config().notify?.digest || paused(cdb, { kind: "notify" })) {
    await send(text)
    return
  }
  const list = (JSON.parse(kv(db, LIVE(project)) ?? "[]") as Pending[]).filter((p) => p.key !== key).slice(-20)
  setKv(db, LIVE(project), JSON.stringify([...list, { key, text }]))
  await upsert(cdb, key, { kind: "shipped", project }, redact(text)).catch(async (e) => {
    console.log(`chat: ${(e as Error).message}`)
    await send(text)
  })
}
/**
 * After a good deploy (chat.deployedPost off): every Shipped post of the project not yet live gets " · Live ✓" on its first line. Returns how
 * many. A post whose edit failed stays in the list, so the next deploy tries it again.
 */
export async function markLive(db: DB, project: string, o: Chat = {}): Promise<number> {
  const list = JSON.parse(kv(db, LIVE(project)) ?? "[]") as Pending[]
  if (!list.length) return 0
  const { cdb, upsert } = await chatOf(o)
  if (!cdb) return 0
  const failed: Pending[] = []
  for (const s of list) {
    const [head, ...rest] = s.text.split("\n")
    await upsert(cdb, s.key, { kind: "shipped", project }, [`${head} · Live ✓`, ...rest].join("\n")).catch((e) => {
      console.log(`chat: could not add Live to a Shipped post: ${(e as Error).message}`)
      failed.push(s)
    })
  }
  // a Shipped post that arrived during the edits is not live yet: it stays too
  const done = new Set(list.filter((s) => !failed.includes(s)).map((s) => s.key))
  const left = (JSON.parse(kv(db, LIVE(project)) ?? "[]") as Pending[]).filter((s) => !done.has(s.key))
  if (left.length) setKv(db, LIVE(project), JSON.stringify(left))
  else db.prepare("DELETE FROM kv WHERE k=?").run(LIVE(project))
  return list.length - failed.length
}

// ---- the live board -------------------------------------------------------------------
const hhmm = (now: number) => zoned(now).toISOString().slice(11, 16)
const ago = (iso: string, now: number) => {
  const m = Math.max(0, Math.round((now - Date.parse(iso)) / 60_000))
  return m < 60 ? `${m} min ago` : m < 2880 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`
}
/** The stage word of a ticket's last status line ("Testing" from "Testing: running 3 flows"), kept by the ticket graph (kv chat:doing:<id>). */
const stageOf = (db: DB, id: number) => kv(db, `chat:doing:${id}`)?.match(/^([A-Z][\w ]{1,20}?)(?::|$)/)?.[1]
/** The pinned live board in plain words: what is building (at most 5), what waits for the owner, the queue, the last ship, what is paused. */
export function boardText(db: DB, now = Date.now(), paused: string[] = []): string {
  const building = db.prepare("SELECT id, project, title FROM tickets WHERE status='running' ORDER BY updated_at").all() as { id: number; project: string; title: string }[]
  const queued = (db.prepare("SELECT COUNT(*) n FROM tickets WHERE status='ready'").get() as { n: number }).n
  const waiting = (
    db.prepare("SELECT COUNT(*) n FROM tickets WHERE dup_of IS NULL AND (status='approval' OR (status='failed' AND updated_at>=?))").get(new Date(now - 7 * 86_400_000).toISOString()) as { n: number }
  ).n
  const last = db.prepare("SELECT project, title, updated_at FROM tickets WHERE status='shipped' AND onto IS NULL ORDER BY updated_at DESC LIMIT 1").get() as
    | { project: string; title: string; updated_at: string }
    | undefined
  const lines = [`📋 Right now · updated ${hhmm(now)}`]
  if (!building.length && !queued) lines.push("Nothing building and nothing queued.")
  else {
    for (const t of building.slice(0, 5)) {
      const st = stageOf(db, t.id)
      lines.push(`Building: ${t.project} · ${chatTitle(t.project, t.title)}${st ? ` (${st})` : ""}`)
    }
    if (building.length > 5) lines.push(`and ${building.length - 5} more building`)
    lines.push(`Queued: ${queued}`)
  }
  lines.push(`Waiting for you: ${waiting}`)
  if (last) lines.push(`Last shipped: ${chatTitle(last.project, last.title)}, ${ago(last.updated_at, now)}`)
  if (paused.length) lines.push(`Paused: ${paused.join(", ")}`)
  return lines.join("\n")
}
/** Post or edit the pinned board (chat.board live). Edits never ping and are skipped when only the time changed; a message deleted by hand is posted and pinned again. */
export async function updateLiveBoard(db: DB, fetcher: typeof fetch = fetch, now = Date.now(), paused: string[] = []): Promise<void> {
  const text = boardText(db, now, paused),
    same = text.split("\n").slice(1).join("\n")
  if (kv(db, "chat:board:text") === same) return
  const { platform } = await import("./platform.ts"),
    { readSecrets } = await import("../notify.ts")
  const chat = await platform(),
    before = kv(db, `${chat.prefix}:msg:board`)
  const id = await chat.upsert(db, "board", { kind: "brief" }, text, undefined, fetcher)
  setKv(db, "chat:board:text", same)
  const token = readSecrets().DISCORD_BOT_TOKEN
  if (id && id !== before && token && chat.name === "discord") await chat.api(token, "PUT", `/channels/${kv(db, "discord:ch:daily-update")}/pins/${id}`, undefined, fetcher).catch(() => {})
}

// ---- the morning brief ----------------------------------------------------------------
/**
 * Brief sections cut to at most `max` lines in all (chat.briefMaxLines; 0 = no limit). When cut, the last line says how many more lines are
 * on the dashboard. Headings count as lines; a heading is never left without a line under it.
 */
export function capBrief(sections: string[], max = chatSetting("briefMaxLines")): string[] {
  const total = sections.reduce((n, s) => n + s.split("\n").length, 0)
  if (!max || total <= max) return sections
  const out: string[] = []
  let used = 0
  for (const s of sections) {
    const lines = s.split("\n"),
      room = max - 1 - used
    if (room <= 0) break
    let keep = lines.slice(0, room)
    if (keep.length === 1 && lines.length > 1 && keep[0].startsWith("#")) keep = [] // a heading with nothing under it
    if (!keep.length) break
    out.push(keep.join("\n"))
    used += keep.length
  }
  const hidden = sections.reduce((n, s) => n + s.split("\n").filter((l) => !l.startsWith("#")).length, 0) - out.reduce((n, s) => n + s.split("\n").filter((l) => !l.startsWith("#")).length, 0)
  return [...out, `and ${hidden} more on the dashboard`]
}
