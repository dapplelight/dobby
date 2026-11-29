// Telegram (beta): one private chat between the owner and their bot. No channels, so Telegram gets what the owner acts on or reads
// (#needs-you cards, the daily update, releases, health, front desk answers); team chatter (ticket threads, Lead reports, idea cards) stays on the dashboard.
// Sends call the Bot API with fetch (plain text, no parse_mode: nothing to escape); listening is the Chat SDK Telegram adapter in long-polling mode, so no public URL.
// Secrets: TELEGRAM_BOT_TOKEN (from @BotFather) and TELEGRAM_CHAT_ID (the owner's chat with the bot) in ~/.config/dobby/secrets.env.
// Not configured = telegramOn() is null and notify() writes to outbox.log.
import { createHash } from "node:crypto"
import type { Chat } from "chat"
import type { DB } from "../db.ts"
import { open } from "../db.ts"
import { chunks, laneOf, lanes, plainAck, route } from "../discord.ts"
import { readSecrets, redact as redactAll, secretValues, silentAt, type Buttons } from "../notify.ts"
import { zoned } from "../config.ts"
import { cut, kv, setKv, type Event, type Owned, type Rich } from "./common.ts"
import type { Platform } from "./platform.ts"

const API = "https://api.telegram.org"
const MAX = 4000 // a message holds 4096 characters
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
/** Redact like everywhere else, but the chat id is an id, not a secret: masking it would send to nowhere. */
const redact = (s: string) =>
  redactAll(
    s,
    secretValues().filter((v) => v !== readSecrets().TELEGRAM_CHAT_ID),
  )
export const BOT_TOKEN = /^\d{6,12}:[A-Za-z0-9_-]{30,}$/

const token = () => {
  const t = readSecrets().TELEGRAM_BOT_TOKEN
  if (!t) throw new Error("no TELEGRAM_BOT_TOKEN in ~/.config/dobby/secrets.env")
  return t
}
const chat = () => {
  const c = readSecrets().TELEGRAM_CHAT_ID
  if (!c) throw new Error("no TELEGRAM_CHAT_ID: run dobby add telegram and send your bot a message")
  return c
}

/** One Bot API call. On a 429 waits retry_after (at most 60 s), 3 tries. Errors name the method and Telegram's description, never the token. */
export async function api<T = any>(tok: string | null, method: string, body: Record<string, unknown> = {}, fetcher: typeof fetch = fetch, timeoutMs = 15_000): Promise<T> {
  for (let i = 0; ; i++) {
    let r: { ok: boolean; result?: T; description?: string; error_code?: number; parameters?: { retry_after?: number } }
    try {
      const res = await fetcher(`${API}/bot${tok ?? token()}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: redact(JSON.stringify(body)),
        signal: AbortSignal.timeout(timeoutMs),
      })
      r = await res.json()
    } catch (e) {
      throw new Error(`telegram ${method} ${redact((e as Error).message).slice(0, 120)}`, { cause: e })
    }
    if (r.ok) return r.result as T
    if (r.error_code === 429 && i < 2) {
      await sleep(Math.min(r.parameters?.retry_after ?? 1, 60) * 1000)
      continue
    }
    throw new Error(`telegram ${method} ${r.error_code ?? ""} ${redact(r.description ?? "failed").slice(0, 120)}`.replace(/\s+/g, " "))
  }
}

let cached: DB | undefined
/** The DB when Telegram is set up (token + chat id), else null: callers then skip (outbox.log). */
export function telegramOn(): DB | null {
  if (process.env.NODE_TEST_CONTEXT && !process.env.DOBBY_SECRETS) return null // `node --test` without a temp secrets file must never reach the live bot
  const s = readSecrets()
  if (!s.TELEGRAM_BOT_TOKEN || !s.TELEGRAM_CHAT_ID) return null
  return (cached ??= open())
}

// ---- text and buttons ---------------------------------------------------------------
/** Dobby's Discord-flavoured Markdown as plain text: headings, **bold** and -# footers lose their marks; [t](u) becomes "t: u". */
const plain = (s: string) =>
  s
    .replace(/^#{1,3} (.*)$/gm, "$1")
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/^-# (.*)$/gm, "$1")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, "$1: $2")

/** callback_data holds 64 bytes: longer button data is kept in kv under a short hash. */
const callbackData = (db: DB | undefined, data: string) => {
  if (Buffer.byteLength(data) <= 64) return data
  const k = `k:${createHash("sha1").update(data).digest("hex").slice(0, 16)}`
  if (db) setKv(db, `telegram:btn:${k}`, data)
  return k
}
export const buttonData = (db: DB, data: string) => (data.startsWith("k:") ? (kv(db, `telegram:btn:${data}`) ?? "") : data)
/** One button per row: easy to hit on a phone. */
const keyboard = (db: DB | undefined, buttons?: Buttons) =>
  buttons?.length
    ? { inline_keyboard: buttons.slice(0, 20).map((b) => [b.url ? { text: b.text.slice(0, 64), url: b.url } : { text: b.text.slice(0, 64), callback_data: callbackData(db, b.data) }]) }
    : undefined

/** Quiet hours from the config (quietHours, in the config timezone, as Discord): still sent at once, but silent. */
const silent = () => silentAt(zoned().getUTCHours())

// ---- sending ------------------------------------------------------------------------
async function send(db: DB | undefined, text: string, buttons?: Buttons, fetcher: typeof fetch = fetch, loud = true): Promise<string> {
  const parts = chunks(text, MAX)
  let id = ""
  for (const [i, part] of parts.entries()) {
    const m = await api<{ message_id: number }>(
      null,
      "sendMessage",
      {
        chat_id: chat(),
        text: part,
        reply_markup: i === parts.length - 1 ? keyboard(db, buttons) : undefined,
        link_preview_options: { is_disabled: true },
        disable_notification: !loud || silent(),
      },
      fetcher,
    )
    id = String(m.message_id)
  }
  return id
}

/** Post as a team member: the role's name on the first line. Only #needs-you pings; the rest arrive silently. Returns the message id. */
export async function post(db: DB, e: Event, text: string, buttons?: Buttons, fetcher: typeof fetch = fetch): Promise<string> {
  const r = route(e)
  return send(db, `${r.as}\n${plain(text)}`, buttons, fetcher, r.channel === "needs-you")
}

/** The morning summary: the parts as one message (split when long), a dashboard button last. */
async function postBrief(db: DB, rich: Rich, fetcher: typeof fetch = fetch): Promise<string> {
  return send(db, `${route({ kind: "brief" }).as}\n${plain(rich.sections.join("\n\n"))}`, rich.link ? [{ text: "Open dashboard", data: "", url: rich.link }] : undefined, fetcher, false)
}

/** Rewrite one of our messages in place: new text, new buttons (none = buttons removed). Edits never ping. */
async function edit(db: DB, _channel: string, id: string, text: string, buttons?: Buttons, fetcher: typeof fetch = fetch, _thread?: string) {
  await api(
    null,
    "editMessageText",
    { chat_id: chat(), message_id: Number(id), text: cut(plain(text), MAX), reply_markup: keyboard(db, buttons) ?? { inline_keyboard: [] }, link_preview_options: { is_disabled: true } },
    fetcher,
  ).catch((e) => {
    if (!/message is not modified/.test((e as Error).message)) throw e
  })
}

const gone = (err: unknown) => /message to edit not found|message can't be edited|MESSAGE_ID_INVALID/i.test((err as Error).message)

/** One message per key (kv telegram:msg:<key>), kept current: the first call posts, later calls edit it. Deleted or too old to edit = post a fresh one. */
export async function upsert(db: DB, key: string, e: Event, text: string, buttons?: Buttons, fetcher: typeof fetch = fetch): Promise<string> {
  const id = kv(db, `telegram:msg:${key}`)
  if (id) {
    try {
      await edit(db, "", id, `${route(e).as}\n${text}`, buttons, fetcher)
      return id
    } catch (err) {
      if (!gone(err)) throw err
    }
  }
  const fresh = await post(db, e, text, buttons, fetcher)
  setKv(db, `telegram:msg:${key}`, fresh)
  return fresh
}

/** One card per key: the same state (first line) edits it quietly; a new state deletes the old card and posts a fresh one, so the owner is pinged once per change. */
async function prCard(db: DB, key: string, head: string, e: Event, text: string, buttons?: Buttons, fetcher: typeof fetch = fetch): Promise<string> {
  const id = kv(db, `telegram:msg:${key}`)
  if (id && kv(db, `telegram:msg:${key}:head`) === head) return upsert(db, key, e, text, buttons, fetcher)
  if (id) await api(null, "deleteMessage", { chat_id: chat(), message_id: Number(id) }, fetcher).catch(() => {})
  const fresh = await post(db, e, text, buttons, fetcher)
  setKv(db, `telegram:msg:${key}`, fresh)
  setKv(db, `telegram:msg:${key}:head`, head)
  return fresh
}

// Team chatter has no place in a one-chat setup: ticket threads, Lead reports and idea cards stay on the dashboard.
export const team = async (_e: Event, _text: string, _buttons?: Buttons): Promise<string | null> => null
const ticketStatus = async (_db: DB, _e: Extract<Event, { kind: "ticket" }>, _line: string, _fetcher?: typeof fetch): Promise<undefined> => undefined
const teamStatus = async (_e: Extract<Event, { kind: "ticket" }>, _line: string) => {}
const postIdea = async (_idea: { id: number }) => {}
const openBrainThread = async (_db: DB, channelId: string, cardId: string, _ideaId: number, _title: string) => `${channelId}:${cardId}`
const brainSay = (_thread: string, text: string, buttons?: Buttons) => send(telegramOn() ?? undefined, plain(text), buttons)

/** Write a button's result into the tapped message. `app` is the chat id and `token` the message id (set by the listener). False = couldn't; caller posts instead. A failed action keeps the card's buttons. */
export async function answerTap(o: { app: string; token: string; content: string; data: string; components?: unknown[] }, out: string, fetcher: typeof fetch = fetch, ok = true) {
  if (!o.app || !o.token) return false
  try {
    await api(
      null,
      "editMessageText",
      {
        chat_id: o.app,
        message_id: Number(o.token),
        text: cut(`${o.content}\n\n→ ${plain(out.trim() || "done")}`, MAX),
        link_preview_options: { is_disabled: true },
        reply_markup: ok ? { inline_keyboard: [] } : { inline_keyboard: o.components ?? [] },
      },
      fetcher,
    )
    return true
  } catch (e) {
    return /message is not modified/.test((e as Error).message)
  }
}

/** Answer in the chat (the front desk reply). */
const dm = (_chat: string, text: string) => send(telegramOn() ?? undefined, plain(text), undefined, fetch, false)

// ---- setup --------------------------------------------------------------------------
const inviteUrl = async () => "https://t.me/BotFather"
const intentHint = async () => null

/** The chat id of the last private message sent to the bot, or "" (the owner sends the bot any message once). */
export async function findChat(fetcher: typeof fetch = fetch): Promise<string> {
  const u = await api<{ message?: { chat?: { id?: number; type?: string } } }[]>(null, "getUpdates", { allowed_updates: ["message"] }, fetcher)
  return String(u.findLast((r) => r.message?.chat?.type === "private")?.message?.chat?.id ?? "")
}

/** Checks the token and the chat (a hello the owner sees). Returns the bot's @name. */
async function setup(_db: DB, fetcher: typeof fetch = fetch, _log?: (m: string) => void) {
  const me = await api<{ username: string }>(null, "getMe", {}, fetcher)
  await api(null, "getChat", { chat_id: chat() }, fetcher)
  return `@${me.username}`
}

// ---- listening ----------------------------------------------------------------------
export type TgTap = { data: string; messageId: string; chatId: string; userId: string; text: string; keyboard?: unknown[] }
export type TgMsg = { text: string; chatId: string; userId: string; private: boolean }

/** Taps and owner messages in, the same Owned events out. Only the owner's own chat is obeyed. */
export function makeFeed(db: DB, handle: (o: Owned) => Promise<void>, fetcher: typeof fetch = fetch, log = (m: string) => console.log(m)) {
  const lane = lanes((m) => log(m.replace(/^discord: /, "telegram: ")))
  const is = (id: string) => !!id && id === (readSecrets().TELEGRAM_CHAT_ID ?? "")
  const inflight = new Set<string>() // message ids with a tap running: a fast second tap must not approve/merge twice
  return {
    tap(t: TgTap) {
      const data = buttonData(db, t.data)
      if (!is(t.userId) || !is(t.chatId) || !data || inflight.has(t.messageId)) return Promise.resolve()
      inflight.add(t.messageId)
      // no text read back = never rewrite the card (that would wipe it); app "" makes the final answerTap fail and the caller posts instead
      const o: Owned & { kind: "button" } = { kind: "button", data, id: t.messageId, token: t.messageId, content: t.text, app: t.text ? t.chatId : "", components: t.keyboard }
      return (async () => {
        if (t.text) await answerTap(o, plainAck(db, data), fetcher).catch(() => false)
        await lane(laneOf(o), () => handle(o))
      })()
        .catch((e) => log(`telegram ack: ${(e as Error).message}`))
        .finally(() => inflight.delete(t.messageId))
    },
    message(m: TgMsg) {
      const text = m.text.trim()
      if (!m.private || !is(m.chatId) || !is(m.userId) || !text || text === "/start") return
      void lane(laneOf({ kind: "ask", text }), () => handle({ kind: "ask", text, dm: m.chatId }))
    },
  }
}

/** Hook the Chat SDK's handlers to the feed. The SDK answers the callback query (the button's spinner) itself. */
function attach(chat: Pick<Chat, "onAction" | "onDirectMessage">, feed: ReturnType<typeof makeFeed>) {
  chat.onAction(async (e) => {
    const q = e.raw as { data?: string; message?: { message_id?: number; chat?: { id?: number }; text?: string; reply_markup?: { inline_keyboard?: unknown[] } } }
    await feed.tap({
      data: String(q.data ?? e.value ?? ""),
      messageId: String(q.message?.message_id ?? ""),
      chatId: String(q.message?.chat?.id ?? ""),
      userId: e.user.userId,
      text: q.message?.text ?? "",
      keyboard: q.message?.reply_markup?.inline_keyboard,
    })
  })
  chat.onDirectMessage((_t, m) => {
    const r = m.raw as { chat?: { id?: number; type?: string }; text?: string }
    feed.message({ text: String(r?.text ?? m.text), chatId: String(r?.chat?.id ?? ""), userId: m.author.userId, private: r?.chat?.type === "private" })
  })
}

/**
 * Long polling through the Chat SDK; never returns. A start that fails (bad token, Telegram down) backs off 1 s to 60 s; a rejected token waits 10 min.
 * ponytail: a token revoked mid-run logs and sits idle until the listener restarts.
 */
async function listen(db: DB, handle: (o: Owned) => Promise<void>) {
  const { TELEGRAM_BOT_TOKEN: botToken, TELEGRAM_CHAT_ID: owner } = readSecrets()
  if (!botToken || !owner) {
    console.log("telegram: TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID are not both in secrets.env; not listening (run: dobby add telegram)")
    return new Promise<never>(() => {})
  } // idle: launchd must not crash-loop
  const { Chat } = await import("chat"),
    { createTelegramAdapter } = await import("@chat-adapter/telegram"),
    { createMemoryState } = await import("@chat-adapter/state-memory")
  const feed = makeFeed(db, handle)
  const logger = {
    child: () => logger,
    debug() {},
    info: (m: string) => {
      if (/polling started/i.test(m)) console.log("telegram: connected")
    },
    warn: (m: string) => console.log(`telegram: ${redact(m)}`),
    error: (m: string, ...a: unknown[]) => console.log(`telegram: ${redact(`${m} ${a.map((x) => JSON.stringify(x)).join(" ")}`).slice(0, 200)}`),
  }
  console.log("telegram: listening through Chat SDK (long polling)")
  for (let backoff = 1000; ;) {
    try {
      // A fresh Chat + adapter per attempt: Chat caches a failed initialize() forever.
      const chat = new Chat({
        userName: "dobby",
        adapters: { telegram: createTelegramAdapter({ mode: "polling", botToken, allowedUserIds: [owner], logger }) },
        state: createMemoryState(),
        logger,
        concurrency: "concurrent",
      })
      attach(chat, feed)
      await chat.initialize()
      await new Promise(() => {})
    } catch (e) {
      const msg = redact(String(e))
      console.log(`telegram: listener restarting (${msg.slice(0, 120)})`)
      await sleep(/401|Unauthorized/.test(msg) ? 600_000 : backoff + Math.random() * 1000)
      backoff = Math.min(backoff * 2, 60_000)
    }
  }
}

export const telegram: Platform = {
  name: "telegram",
  prefix: "telegram",
  post,
  postBrief,
  edit,
  upsert,
  prCard,
  team,
  ticketStatus,
  teamStatus,
  postIdea,
  openBrainThread,
  brainSay,
  answerTap,
  dm,
  setup,
  inviteUrl,
  intentHint,
  api: (tok, _method, path, body, fetcher) => api(tok, path, body as Record<string, unknown>, fetcher),
  channels: [],
  listen,
}
