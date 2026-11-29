// Voice standup (config standup.voice, default off): once a day a ~60-second spoken summary (shipped, stuck, needs you), posted as audio to Discord or Telegram.
// Speech comes from a tool on this machine (`say` on macOS, `espeak-ng` elsewhere), run with an argument array: no shell, no network, no API credits.
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import type { DB } from "./db.ts"
import { config, zoned } from "./config.ts"
import { chatOn, route } from "./chat/platform.ts"
import { kv, setKv } from "./chat/common.ts"
import { readSecrets, redact, shortTitle } from "./notify.ts"
import { gatesLine } from "./gates.ts"

const WORDS = 150 // about 60 seconds at a calm speaking pace
type Row = { title: string }
const say = (rows: Row[], none: string, lead: string) => {
  if (!rows.length) return none
  const names = rows.slice(0, 3).map((r) => shortTitle(r.title) || "an untitled ticket")
  return `${lead} ${rows.length}: ${names.join("; ")}${rows.length > 3 ? `; and ${rows.length - 3} more` : ""}.`
}

/** The words to speak for one day (YYYY-MM-DD, local): shipped that day, stuck now (fixing or failed), waiting on you now (approval). At most WORDS words. */
export function standupText(db: DB, day: string) {
  const q = (where: string) => db.prepare(`SELECT title FROM tickets WHERE ${where} ORDER BY updated_at`).all(day) as Row[]
  const shipped = q("status='shipped' AND onto IS NULL AND date(updated_at, 'localtime') = ?")
  // failed is an end state: only the last day's failures count as stuck (like cos.ts), newest first, duplicates skipped
  const stuck = db
    .prepare("SELECT title FROM tickets WHERE dup_of IS NULL AND (status='fixing' OR (status='failed' AND datetime(updated_at) >= datetime('now','-1 day'))) ORDER BY updated_at DESC")
    .all() as Row[]
  const needs = db.prepare("SELECT title FROM tickets WHERE status='approval' ORDER BY updated_at").all() as Row[]
  // gates.* in observe: what they would have blocked in the last day, and which are ready for enforce (gates.promoteAfterRuns, promoteMaxFalseRate)
  const gates = gatesLine(db, Date.now() - 86_400_000)
  const text = [
    "Dobby standup.",
    say(shipped, "Nothing shipped today.", "Shipped today,"),
    say(stuck, "Nothing is stuck.", "Stuck,"),
    say(needs, "Nothing needs you.", "Needs you,"),
    gates ? `Gates ${gates}.` : "",
  ]
    .filter(Boolean)
    .join(" ")
  return text.split(/\s+/).slice(0, WORDS).join(" ")
}

/** Text to an audio file in dir, or null when this machine has no speech tool. */
export function speak(text: string, dir: string, platform = process.platform): string | null {
  const src = join(dir, "standup.txt")
  writeFileSync(src, text)
  const [bin, args, out] =
    platform === "darwin"
      ? (["say", ["-r", "165", "--data-format=aac", "-o", join(dir, "standup.m4a"), "-f", src], "standup.m4a"] as const)
      : (["espeak-ng", ["-s", "160", "-w", join(dir, "standup.wav"), "-f", src], "standup.wav"] as const)
  try {
    execFileSync(bin, args, { timeout: 60_000, stdio: "ignore" })
  } catch {
    return null
  }
  return join(dir, out)
}

/** Post the audio file to the chat that is set up. Discord: the #daily-update webhook. Telegram: sendAudio (sendDocument for wav). Slack is not supported. */
export async function postAudio(db: DB, file: string, caption: string, fetcher: typeof fetch = fetch): Promise<void> {
  const platform = config().chat?.platform ?? "discord"
  const form = new FormData()
  let url: string
  if (platform === "discord") {
    const r = route({ kind: "brief" }),
      wh = kv(db, `discord:wh:${r.channel}`)
    if (!wh) throw new Error(`no webhook for #${r.channel}: run dobby discord setup`)
    url = `https://discord.com/api/v10/webhooks/${wh}`
    form.set("payload_json", JSON.stringify({ username: r.as, content: caption, flags: 4096 }))
    form.set("files[0]", new Blob([readFileSync(file)]), basename(file))
  } else if (platform === "telegram") {
    const s = readSecrets()
    if (!s.TELEGRAM_BOT_TOKEN || !s.TELEGRAM_CHAT_ID) throw new Error("telegram is not set up")
    const audio = file.endsWith(".m4a")
    url = `https://api.telegram.org/bot${s.TELEGRAM_BOT_TOKEN}/${audio ? "sendAudio" : "sendDocument"}`
    form.set("chat_id", s.TELEGRAM_CHAT_ID)
    form.set("caption", caption)
    form.set("disable_notification", "true")
    form.set(audio ? "audio" : "document", new Blob([readFileSync(file)]), basename(file))
  } else throw new Error(`voice standup is not supported on ${platform}`)
  let res: Response
  try {
    res = await fetcher(url, { method: "POST", body: form, signal: AbortSignal.timeout(60_000) })
  } catch (e) {
    throw new Error(`standup audio: ${redact((e as Error).message).slice(0, 120)}`, { cause: e })
  } // the URL holds a token: never in the error
  if (!res.ok) throw new Error(`standup audio: ${platform} answered ${res.status}`)
}

/**
 * Tick: once a day, from standup.hour (default 19, your time zone), when standup.voice is on and chat is set up. Returns a log line, or "" when it did nothing.
 * Tried once a day, even when it fails (no speech tool, post refused): the line says why, and the next day tries again.
 */
export async function voiceStandup(db: DB, o: { speak?: typeof speak; post?: typeof postAudio; on?: boolean; hour?: number; chat?: boolean; at?: number } = {}): Promise<string> {
  const c = config().standup
  if (!(o.on ?? c?.voice) || zoned(o.at).getUTCHours() < (o.hour ?? c?.hour ?? 19)) return ""
  const day = new Date(o.at ?? Date.now()).toLocaleDateString("sv"),
    key = `standup:${day}`
  if (kv(db, key) || !(o.chat ?? chatOn())) return ""
  setKv(db, key, "1")
  const text = standupText(db, day),
    dir = mkdtempSync(join(tmpdir(), "dobby-standup-"))
  try {
    const file = (o.speak ?? speak)(text, dir)
    if (!file) return "voice standup: no speech tool here (macOS `say` or `espeak-ng`), skipped"
    await (o.post ?? postAudio)(db, file, `🎙 Dobby standup · ${day}`)
    return "voice standup posted"
  } catch (e) {
    return `voice standup: ${(e as Error).message}`
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
