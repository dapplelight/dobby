// A Discord post that failed before anything was made (a connect error) is kept and sent again on the next ticks; after discord.postRetries tries the owner is told plainly.
// A post that timed out is never sent again: Discord may have made the message. Offline: temp dir, fetch stubbed.
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-post-timeout-`)
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/secrets.env`
process.env.DOBBY_CONFIG = `${dir}/config.json`
writeFileSync(process.env.DOBBY_SECRETS, "DISCORD_BOT_TOKEN=bot\n")
writeFileSync(process.env.DOBBY_CONFIG, JSON.stringify({ discord: { timeoutSec: 1, postRetries: 2 } }))
const { asIs, notify, retryPosts } = await import("../src/notify.ts")
const { setKv } = await import("../src/discord.ts")
const { open } = await import("../src/db.ts")
const db = open()
for (const c of ["needs-you", "system-status"]) setKv(db, `discord:wh:${c}`, `${c}-id/${c}-token`)

const held = () => db.prepare("SELECT count(*) n FROM kv WHERE k LIKE 'notify:retry:%'").get() as { n: number }
const ok = (async () => new Response(JSON.stringify({ id: "m1", channel_id: "c1" }))) as unknown as typeof fetch
// an unreachable Discord: the request never left, so nothing was made
const down = (async () => {
  throw new TypeError("fetch failed")
}) as unknown as typeof fetch
// a Discord that never answers in time: only the call's own timeout signal ends it, the way the real fetch fails
const hang = ((_u: string, init?: RequestInit) => new Promise((_, no) => init!.signal!.addEventListener("abort", () => no(init!.signal!.reason)))) as unknown as typeof fetch

test("a post that could not connect waits in the outbox, then is delivered on a later tick", async () => {
  assert.equal(await notify("Merged: add a farewell helper", down, undefined, { kind: "health" }, asIs), false)
  assert.match(readFileSync(`${dir}/outbox.log`, "utf8"), /fetch failed\] Merged: add a farewell helper/)
  assert.equal(held().n, 1)
  assert.equal(await retryPosts(db, ok), 1)
  assert.equal(held().n, 0)
})

test("a post that times out is not sent again: Discord may have made it, and a second one pings again", async () => {
  assert.equal(await notify("Merged: slow answer", hang, undefined, { kind: "health" }, asIs), false)
  assert.match(readFileSync(`${dir}/outbox.log`, "utf8"), /aborted due to timeout\] Merged: slow answer/)
  assert.equal(held().n, 0)
})

test("a post that keeps failing to connect is dropped after discord.postRetries tries, with a plain notice", async () => {
  const say = console.log,
    said: string[] = []
  console.log = (t: string) => said.push(t)
  try {
    await notify("Merged: second change", down, undefined, { kind: "health" }, asIs)
    assert.equal(await retryPosts(db, down), 0) // try 1 fails, held again
    assert.equal(held().n, 1)
    assert.equal(await retryPosts(db, down), 0) // try 2 fails, the last
  } finally {
    console.log = say
  }
  assert.equal(held().n, 0)
  assert.match(said.join("\n"), /could not post to Discord after 2 retries .*fetch failed.*Merged: second change/)
})

test("a 4xx is our mistake: not retried", async () => {
  await notify("bad", (async () => new Response("{}", { status: 403 })) as unknown as typeof fetch, undefined, { kind: "health" }, asIs)
  assert.equal(held().n, 0)
})

test("a long message whose later part fails is not sent again: the earlier part is already there", async () => {
  let calls = 0
  const second = ((u: string, init?: RequestInit) => (++calls === 1 ? ok(u, init) : down(u, init))) as unknown as typeof fetch
  const before = held().n
  assert.equal(await notify(`Merged: long\n${"x".repeat(1500)}\n${"y".repeat(1500)}`, second, undefined, { kind: "health" }, asIs), false)
  assert.equal(held().n, before)
})

test("a retried PR card keeps the original first line as its state, not the summary put in front", async () => {
  const text = "PR ready: add a farewell helper\nhttps://github.com/acme/app/pull/7"
  const front = async (t: string) => `What happened: x\n${t}`
  assert.equal(await notify(text, down, [{ text: "Approve", data: "approve 7" }], undefined, front), false)
  assert.equal(await retryPosts(db, ok), 1)
  assert.equal((db.prepare("SELECT v FROM kv WHERE k='discord:msg:pr:acme/app#7:head'").get() as { v: string }).v, "PR ready: add a farewell helper")
})

test("retryPosts stops at the first post that fails again: one call per tick, not one per held post", async () => {
  for (const t of ["Merged: a", "Merged: b", "Merged: c"]) await notify(t, down, undefined, { kind: "health" }, asIs)
  let calls = 0
  const counting = ((u: string, init?: RequestInit) => (++calls, down(u, init))) as unknown as typeof fetch
  const before = held().n
  assert.equal(await retryPosts(db, counting), 0)
  assert.equal(calls, 1)
  assert.equal(held().n, before) // the first was held again, the others stayed
})
