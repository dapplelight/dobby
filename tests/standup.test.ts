// Voice standup: the spoken text, the once-a-day gate, and the audio post. Offline: speech and posting are faked.
import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-standup-`)
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/keys`
const { open } = await import("../src/db.ts")
const S = await import("../src/standup.ts")

const add = (db: any, title: string, status: string, onto: number | null = null) =>
  db.prepare("INSERT INTO tickets (project,title,status,onto,created_at,updated_at) VALUES ('tally',?,?,?,datetime('now'),datetime('now'))").run(title, status, onto)
const today = new Date().toLocaleDateString("sv")

test("text covers shipped, stuck and needs you, and stays under 150 words", () => {
  const db = open(":memory:")
  assert.match(S.standupText(db, today), /Nothing shipped today\. Nothing is stuck\. Nothing needs you\./)
  add(db, "Add dark mode: tweak src/theme.ts", "shipped")
  add(db, "Review fix on a PR", "shipped", 5) // rework is not shipped
  add(db, "Slow export", "failed")
  add(db, "Pick a plan", "approval")
  const t = S.standupText(db, today)
  assert.match(t, /Shipped today, 1: Add dark mode: tweak\./) // the whole title, the path dropped
  assert.match(t, /Stuck, 1: Slow export\./)
  assert.match(t, /Needs you, 1: Pick a plan\./)
  for (let i = 0; i < 40; i++) add(db, `Long ticket title number ${i} with many words in it`, "approval")
  assert.ok(S.standupText(db, today).split(/\s+/).length <= 150)
})

test("stuck ignores old and duplicate failures and names the newest first", () => {
  const db = open(":memory:")
  const ins = (title: string, ago: string, dup: number | null = null) =>
    db.prepare(`INSERT INTO tickets (project,title,status,dup_of,created_at,updated_at) VALUES ('tally',?,'failed',?,datetime('now','-30 days'),datetime('now',?))`).run(title, dup, ago)
  ins("Ancient failure", "-20 days")
  ins("Duplicate failure", "-1 hours", 1)
  ins("Older recent", "-5 hours")
  ins("Newest recent", "-1 minutes")
  assert.match(S.standupText(db, today), /Stuck, 2: Newest recent; Older recent\./)
})

test("posts once a day, only when on and chat is set up; a failure is a log line", async () => {
  const db = open(":memory:")
  const posts: string[] = []
  const o = { on: true, hour: 0, chat: true, speak: () => "/x/standup.m4a", post: async (_d: any, f: string, c: string) => void posts.push(`${f} ${c}`) }
  assert.equal(await S.voiceStandup(db, { ...o, on: false }), "")
  assert.equal(await S.voiceStandup(db, { ...o, chat: false }), "")
  assert.equal(await S.voiceStandup(db, { ...o, hour: 23, at: new Date().setHours(1, 0, 0, 0) }), "") // before its hour
  assert.equal(await S.voiceStandup(db, o), "voice standup posted")
  assert.match(posts[0], /standup\.m4a 🎙 Dobby standup/)
  assert.equal(await S.voiceStandup(db, o), "") // already today
  assert.equal(posts.length, 1)
  const db2 = open(":memory:")
  assert.match(await S.voiceStandup(db2, { ...o, speak: () => null }), /no speech tool/)
  const db3 = open(":memory:")
  assert.match(
    await S.voiceStandup(db3, {
      ...o,
      post: async () => {
        throw new Error("discord answered 500")
      },
    }),
    /voice standup: discord answered 500/,
  )
})

test("discord post is a multipart upload with the file; an error never holds the token", async () => {
  const { writeFileSync } = await import("node:fs")
  const db = open(":memory:")
  db.prepare("INSERT INTO kv VALUES ('discord:wh:daily-update', 'W1/TOKENVALUE')").run()
  const file = `${dir}/standup.m4a`
  writeFileSync(file, "audio")
  let seen: { url: string; body: FormData } | undefined
  await S.postAudio(db, file, "cap", (async (url: string, init: RequestInit) => ((seen = { url, body: init.body as FormData }), new Response("{}", { status: 200 }))) as any)
  assert.match(seen!.url, /webhooks\/W1\/TOKENVALUE$/)
  assert.equal((seen!.body.get("files[0]") as File).name, "standup.m4a")
  await assert.rejects(S.postAudio(db, file, "cap", (async () => new Response("no", { status: 500 })) as any), (e: Error) => /500/.test(e.message) && !/TOKENVALUE/.test(e.message))
})
