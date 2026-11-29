// Telegram, fully offline: a temp data dir and secrets file, fetch stubbed, no polling. Never touches a real bot.
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/foreman-test-`)
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/secrets.txt`
writeFileSync(process.env.DOBBY_SECRETS, "TELEGRAM_BOT_TOKEN=123456789:AAtest-token-abcdefghijklmnopqrstuvwxyz\nTELEGRAM_CHAT_ID=4242\n")
const tg = await import("../src/chat/telegram.ts")
const { platform } = await import("../src/chat/platform.ts")
const { open } = await import("../src/db.ts")

type Call = { method: string; body: any; url: string }
const stub = (calls: Call[], fail: Record<string, string> = {}) =>
  (async (url: URL, init: RequestInit) => {
    const method = String(url).split("/").pop()!
    calls.push({ method, body: JSON.parse(String(init.body)), url: String(url) })
    return new Response(JSON.stringify(fail[method] ? { ok: false, error_code: 400, description: fail[method] } : { ok: true, result: { message_id: 100 + calls.length, username: "dobby_test_bot" } }))
  }) as unknown as typeof fetch
const tick = () => new Promise((r) => setTimeout(r, 20))
const db = open()

test("post: the role on the first line, plain text, one button per row; only #needs-you pings", async () => {
  const calls: Call[] = []
  await tg.post(
    db,
    { kind: "approval" },
    "**Merge** [PR](https://x.test/1)?",
    [
      { text: "Merge", data: "approve 7" },
      { text: "Decline", data: "decline 7" },
    ],
    stub(calls),
  )
  const b = calls[0].body
  assert.equal(calls[0].method, "sendMessage")
  assert.equal(b.chat_id, "4242", "the chat id is an id, not redacted")
  assert.match(b.text, /\nMerge PR: https:\/\/x\.test\/1\?$/)
  assert.deepEqual(b.reply_markup.inline_keyboard, [[{ text: "Merge", callback_data: "approve 7" }], [{ text: "Decline", callback_data: "decline 7" }]])
  await tg.post(db, { kind: "health" }, "disk ok", undefined, stub(calls))
  assert.equal(calls[1].body.disable_notification, true, "not #needs-you: silent")
  assert.ok(!JSON.stringify(calls.map((c) => c.body)).includes("AAtest-token"), "the token is in the URL only, never a body")
})

test("button data over 64 bytes is kept in kv and comes back on the tap", async () => {
  const calls: Call[] = [],
    long = `send ${"x".repeat(80)}`
  await tg.post(db, { kind: "proposal" }, "draft", [{ text: "Send", data: long }], stub(calls))
  const cb = calls[0].body.reply_markup.inline_keyboard[0][0].callback_data
  assert.ok(Buffer.byteLength(cb) <= 64 && cb.startsWith("k:"))
  assert.equal(tg.buttonData(db, cb), long)
})

test("a tap from the owner acks in the card and hands the action over; anyone else is ignored", async () => {
  const calls: Call[] = [],
    got: unknown[] = []
  const feed = tg.makeFeed(
    db,
    async (o) => void got.push(o),
    stub(calls),
    () => {},
  )
  await feed.tap({ data: "approve 7", messageId: "55", chatId: "999", userId: "999", text: "card" })
  assert.equal(got.length, 0)
  await feed.tap({ data: "approve 7", messageId: "55", chatId: "4242", userId: "4242", text: "card", keyboard: [[{ text: "Merge", callback_data: "approve 7" }]] })
  await tick()
  assert.equal((got[0] as { data: string }).data, "approve 7")
  assert.equal(calls[0].method, "editMessageText")
  assert.equal(calls[0].body.message_id, 55)
  assert.deepEqual(calls[0].body.reply_markup, { inline_keyboard: [] }, "the ack takes the buttons off")
})

test("answerTap: a failed action keeps the card's buttons", async () => {
  const calls: Call[] = [],
    kb = [[{ text: "Merge", callback_data: "approve 7" }]]
  assert.equal(await tg.answerTap({ app: "4242", token: "55", content: "card", data: "approve 7", components: kb }, "merge failed", stub(calls), false), true)
  assert.deepEqual(calls[0].body.reply_markup, { inline_keyboard: kb })
  assert.match(calls[0].body.text, /card\n\n→ merge failed/)
})

test("a private message from the owner goes to the front desk with its chat; /start and other chats do not", async () => {
  const got: { kind: string; text?: string; dm?: string }[] = []
  const feed = tg.makeFeed(
    db,
    async (o) => void got.push(o as never),
    stub([]),
    () => {},
  )
  feed.message({ text: "/start", chatId: "4242", userId: "4242", private: true })
  feed.message({ text: "status", chatId: "999", userId: "999", private: true })
  feed.message({ text: "status", chatId: "4242", userId: "4242", private: true })
  await tick()
  assert.deepEqual(got, [{ kind: "ask", text: "status", dm: "4242" }])
})

test("upsert edits in place; a message too old to edit is posted fresh", async () => {
  const calls: Call[] = []
  const id = await tg.upsert(db, "status", { kind: "health" }, "v1", undefined, stub(calls))
  await tg.upsert(db, "status", { kind: "health" }, "v2", undefined, stub(calls))
  assert.deepEqual(
    calls.map((c) => c.method),
    ["sendMessage", "editMessageText"],
  )
  assert.equal(String(calls[1].body.message_id), id)
  const again: Call[] = []
  await tg.upsert(db, "status", { kind: "health" }, "v3", undefined, stub(again, { editMessageText: "Bad Request: message to edit not found" }))
  assert.deepEqual(
    again.map((c) => c.method),
    ["editMessageText", "sendMessage"],
  )
})

test("team chatter is not sent: one chat holds only what the owner acts on or reads", async () => {
  assert.equal(await tg.team({ kind: "lead", project: "p" }, "report"), null)
})

test("platform('telegram') is Telegram and errors never carry the token", async () => {
  assert.equal((await platform(undefined, undefined, "telegram")).name, "telegram")
  await assert.rejects(tg.api(null, "getMe", {}, stub([], { getMe: "Unauthorized" })), (e: Error) => /telegram getMe 400 Unauthorized/.test(e.message) && !e.message.includes("AAtest"))
})
