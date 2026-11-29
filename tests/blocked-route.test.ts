// #2551: a builder's BLOCKED answer is sorted (Jev) and routed; every route, the fallback and the off switch. Neutral fixture projects, fake Jev, nothing is posted.
import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-blocked-route-`)
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/none`
process.env.JEV_API_KEY = "test-key-not-real"
const { open } = await import("../src/db.ts")
const { addTicket, getTicket, depsOf, setTicket } = await import("../src/lib.ts")
const { config, setConfig } = await import("../src/config.ts")
const R = await import("../src/blocked-route.ts")
const { outsideFilesCard, blockedCard } = await import("../src/chat/messages.ts")

const jev = (answers: Record<string, string>, confidence = 1) =>
  (async () => new Response(JSON.stringify({ answers: Object.fromEntries(Object.entries(answers).map(([k, choice]) => [k, { choice, confidence }])) }))) as unknown as typeof fetch
const sorted = (kind: string, confidence = 1) => jev({ kind }, confidence)
const projects = ["shop", "blog", "docs"]
const mk = (db: ReturnType<typeof open>, project = "shop", title = "Add cart") => {
  const { id } = addTicket(db, { project, title })
  return { id, project, title, onto: null as string | null }
}

test("missing_package: the package is read from the text and recorded; the same package a second time is the owner's", async () => {
  const db = open(":memory:"),
    t = mk(db)
  const text = "BLOCKED: The `left-pad` package is not installed and I have no network. Run npm install left-pad."
  assert.deepEqual(await R.routeBlocked(db, t, text, { projects, fetcher: sorted("missing_package") }), { kind: "missing_package", pkg: "left-pad" })
  assert.deepEqual(R.packagesSent(db, t.id), ["left-pad"])
  assert.equal(await R.routeBlocked(db, t, text, { projects, fetcher: sorted("missing_package") }), null, "second time for the same package")
  assert.deepEqual(
    await R.routeBlocked(db, t, "BLOCKED: need npm install @scope/other@1.2.3", { projects, fetcher: sorted("missing_package") }),
    { kind: "missing_package", pkg: "@scope/other" },
    "a different package is routed",
  )
  assert.equal(await R.routeBlocked(db, mk(db), text, { projects, canSendBack: false, fetcher: sorted("missing_package") }), null, "no build left for the round trip")
  assert.equal(await R.routeBlocked(db, mk(db), "BLOCKED: some dependency is missing", { projects, fetcher: sorted("missing_package") }), null, "no package name found")
  assert.match(R.packageBack("left-pad"), /Add left-pad to package\.json with an exact version and commit; Dobby installs it/)
})

test("packageOf: an English word after the npm verb is not a package name", () => {
  for (const text of [
    "BLOCKED: I cannot run npm install because the sandbox has no network; zod is missing",
    "BLOCKED: npm install fails with ENOTFOUND",
    "npm install failed here",
    "npm i cannot reach the registry",
    "npm add was blocked",
    "BLOCKED: npm install can't reach the registry",
    "npm install won't work",
    "npm install doesn't work",
  ])
    assert.equal(R.packageOf(text), undefined, text)
  assert.equal(R.packageOf("BLOCKED: no network, so run npm install zod"), "zod")
})

test("missing_package post and status line", async () => {
  const db = open(":memory:"),
    t = mk(db),
    said: string[][] = []
  await R.applyRoute(db, t, { kind: "missing_package", pkg: "left-pad" }, async (text, status) => {
    said.push([text, status])
  })
  assert.deepEqual(said, [["📦 The Engineer needs the package left-pad. It is adding it to package.json and Dobby installs it. Nothing for you to do.", "Building: adding left-pad"]])
})

test("wrong_project: back to the backlog with a note naming the project; no owner question", async () => {
  const db = open(":memory:"),
    t = mk(db)
  const r = await R.routeBlocked(db, t, "BLOCKED: this is a blog change, the code lives in the blog repo", { projects, fetcher: sorted("wrong_project") })
  assert.deepEqual(r, { kind: "wrong_project", project: "blog" })
  setTicket(db, t.id, { status: "running" })
  const said: string[][] = []
  await R.applyRoute(db, t, r as never, async (text, status) => {
    said.push([text, status])
  })
  const row = getTicket(db, t.id)!
  assert.equal(row.status, "backlog")
  assert.equal(row.note, "Back in the backlog: this belongs in blog, not here.")
  assert.deepEqual(said, [["↩️ Back in the backlog: this belongs in blog, not here.", "In backlog"]])
  assert.equal(await R.routeBlocked(db, t, "BLOCKED: wrong repo, it is for blog or docs", { projects, fetcher: sorted("wrong_project") }), null, "no single other project named")
  assert.equal(await R.routeBlocked(db, t, "BLOCKED: wrong repo, nobody knows where", { projects, fetcher: sorted("wrong_project") }), null)
})

test("needs_other_work: an open ticket in the same project is set as depends_on and the ticket is ready", async () => {
  const db = open(":memory:"),
    other = mk(db, "shop", "Add the payments API"),
    elsewhere = mk(db, "blog", "Add the payments API"),
    t = mk(db)
  setTicket(db, t.id, { status: "running" })
  const said: string[][] = []
  const r = await R.routeBlocked(db, t, `BLOCKED: needs #${other.id} first`, { projects, fetcher: sorted("needs_other_work") })
  assert.deepEqual(r, { kind: "needs_other_work", match: { id: other.id, title: "Add the payments API" }, reason: `needs #${other.id} first` })
  await R.applyRoute(db, t, r as never, async (text, status) => {
    said.push([text, status])
  })
  assert.deepEqual(depsOf(db, t.id), [other.id])
  assert.equal(getTicket(db, t.id)!.status, "ready")
  assert.equal(getTicket(db, t.id)!.note, `Waits for #${other.id} Add the payments API; it starts when that ships.`)
  assert.deepEqual(said, [[`Waiting for Add the payments API (shop, ticket ${other.id}) to ship first. It starts on its own after that.`, `Waiting on #${other.id}`]])
  // no #id in the text: Jev picks by title; a ticket of another project is never offered
  const t2 = mk(db, "shop", "Show the cart")
  const pick = jev({ kind: "needs_other_work", work: `#${other.id} Add the payments API` })
  const m = await R.routeBlocked(db, t2, "BLOCKED: the payments API does not exist yet", { projects, fetcher: pick })
  assert.equal((m as { match?: { id: number } }).match?.id, other.id)
  assert.notEqual((m as { match?: { id: number } }).match?.id, elsewhere.id)
})

test("needs_other_work with no match: backlog with a note, no depends_on, note never starts with BLOCKED or needs you", async () => {
  const db = open(":memory:"),
    t = mk(db)
  const r = await R.routeBlocked(db, t, "BLOCKED: The auth service must be rewritten first.", { projects, fetcher: sorted("needs_other_work") })
  assert.equal((r as { match?: unknown }).match, undefined)
  const said: string[][] = []
  await R.applyRoute(db, t, r as never, async (text, status) => {
    said.push([text, status])
  })
  const row = getTicket(db, t.id)!
  assert.equal(row.status, "backlog")
  assert.equal(row.note, "Back in the backlog: it needs other work done first (The auth service must be rewritten first). Queue it again once that is done.")
  assert.doesNotMatch(row.note!, /^(?:BLOCKED:|needs you:)/i)
  assert.deepEqual(depsOf(db, t.id), [])
  assert.deepEqual(said, [["↩️ Back in the backlog: it needs other work done first (The auth service must be rewritten first). Queue it again once that is done.", "In backlog"]])
})

test("a ticket that already waits on the candidate is not offered it back (no cycle)", async () => {
  const db = open(":memory:"),
    a = mk(db, "shop", "Add the payments API"),
    t = mk(db)
  db.prepare("UPDATE tickets SET depends_on=? WHERE id=?").run(t.id, a.id)
  assert.equal(await R.matchOpenWork(db, t, `needs #${a.id}`), undefined)
})

test("file_outside_repo: the exact paths, and the card offers Commit them", async () => {
  const db = open(":memory:"),
    t = mk(db)
  const text = "BLOCKED: the spec lives in /Users/me/notes/spec.md and ~/Desktop/mock.png, not in the repo. See https://example.com/x too."
  const r = await R.routeBlocked(db, t, text, { projects, fetcher: sorted("file_outside_repo") })
  assert.deepEqual(r, { kind: "file_outside_repo", paths: ["/Users/me/notes/spec.md", "~/Desktop/mock.png"] })
  assert.equal(await R.routeBlocked(db, t, "BLOCKED: needs a file outside the repo", { projects, fetcher: sorted("file_outside_repo") }), null, "no path in the text")
  const c = outsideFilesCard({ id: 7, project: "shop", title: "Add cart" }, (r as { paths: string[] }).paths, "https://dash.example/t/7")
  assert.equal(
    c.text,
    "🟡 Needs you · shop · Add cart\nThe Engineer needs files that sit outside the repo, and it can't reach them:\n`/Users/me/notes/spec.md`\n`~/Desktop/mock.png`\nCopy them into the repo and commit them, then tap “Commit them” to try again.",
  )
  assert.deepEqual(
    c.buttons.map((b) => [b.text, b.data, b.url]),
    [
      ["Commit them", "queue 7", undefined],
      ["Drop it", "decline 7", undefined],
      ["Open ticket", "", "https://dash.example/t/7"],
    ],
  )
  assert.equal(outsideFilesCard({ id: 7, project: "shop", title: "x" }, ["/a/b.md"]).buttons.length, 2, "no link: no Open ticket")
  const many = outsideFilesCard({ id: 7, project: "shop", title: "x" }, ["/a/1.md", "/a/2.md", "/a/3.md", "/a/4.md", "/a/5.md", "/a/6.md", "/a/7.md"])
  assert.equal(many.text.split("\n").length, 2 + 5 + 1 + 1)
  assert.ok(many.text.includes("and 2 more\nCopy them into the repo"))
  for (const b of c.buttons) assert.ok(b.text.length <= 12, b.text)
})

test("needs_owner, low confidence, no Jev key, a fix round, a project that opted out and blockedRouting off all keep today's card (null)", async () => {
  const db = open(":memory:"),
    t = mk(db),
    text = "BLOCKED: The `left-pad` package is missing. npm install left-pad"
  assert.equal(await R.routeBlocked(db, t, text, { projects, fetcher: sorted("needs_owner") }), null)
  assert.equal(await R.routeBlocked(db, t, text, { projects, fetcher: sorted("missing_package", 0.5) }), null, "under the confidence floor")
  assert.equal(await R.routeBlocked(db, t, text, { projects, fetcher: (async () => new Response("no", { status: 500 })) as unknown as typeof fetch }), null, "Jev down")
  assert.equal(await R.routeBlocked(db, t, text, { projects, useJev: false, fetcher: sorted("missing_package") }), null, "jev: off for the project")
  assert.equal(await R.routeBlocked(db, { ...t, onto: "dobby/3" }, text, { projects, fetcher: sorted("missing_package") }), null, "a fix round")
  assert.deepEqual(R.packagesSent(db, t.id), [], "nothing recorded for any of them")
  const prev = config()
  try {
    setConfig({ ...prev, blockedRouting: false })
    assert.equal(await R.routeBlocked(db, t, text, { projects, fetcher: sorted("missing_package") }), null, "blockedRouting off")
  } finally {
    setConfig(prev)
  }
  assert.deepEqual(await R.routeBlocked(db, t, text, { projects, fetcher: sorted("missing_package") }), { kind: "missing_package", pkg: "left-pad" }, "on again (the default)")
  const c = blockedCard(t, text)
  assert.deepEqual(
    c.buttons.map((b) => b.text),
    ["Try again", "Drop it"],
    "the owner card is unchanged",
  )
})
