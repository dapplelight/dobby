// A size whose model is auto (#2384): Jev picks the Builder model per ticket, the fallback covers an unsure or failed Jev, a failure moves the ticket up one step,
// build.jevModel (and a project's jev_model) is the one switch. Offline: in-memory DB, fake Jev.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-model-pick-`)
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/secrets.env`
process.env.DOBBY_CONFIG = `${dir}/config.json`
process.env.JEV_API_KEY = "test"
for (const [name, extra] of [
  ["shop", ""],
  ["blog", "jev: off\n"],
  ["optin", "jev_model: on\n"],
  ["optout", "jev_model: off\n"],
]) {
  mkdirSync(`${dir}/projects/${name}`, { recursive: true })
  writeFileSync(`${dir}/projects/${name}/dobby.md`, `---\nbase: main\n${extra}---\nrules`)
}
writeFileSync(`${dir}/config.json`, JSON.stringify({ paths: { projects: `${dir}/projects` } }))

const { open } = await import("../src/db.ts")
const { addTicket } = await import("../src/lib.ts")
const { showText } = await import("../src/actions.ts")
const { baseConfig, withConfig } = await import("../src/config.ts")
const { defaultSize, smallest } = await import("../src/sizes.ts")
const { pickModel, modelLine, modelFor } = await import("../src/model-pick.ts")
const { metaIssues } = await import("../src/project-keys.ts")
const { report } = await import("../src/usage.ts")

const AUTO = defaultSize()
const cfg = (on: boolean, build: Record<string, unknown> = {}) => ({
  ...baseConfig(),
  sizes: baseConfig().sizes.map((s) => (s.name === AUTO ? { ...s, model: "auto" } : s)),
  build: { ...(on ? { jevModel: "on" as const } : {}), ...build },
})
const jev = (choice: string, confidence: number) => (async () => new Response(JSON.stringify({ answers: { model: { choice, confidence } } }))) as unknown as typeof fetch
const never = (async () => {
  throw new Error("Jev must not be asked")
}) as unknown as typeof fetch
const ticket = (db: ReturnType<typeof open>, project = "shop", size = AUTO) => {
  const id = addTicket(db, { project, title: "Add a retry to the sync job", done_when: "The sync retries twice.", size }).id
  return { id, project, size, title: "Add a retry to the sync job", done_when: "The sync retries twice." }
}
const failBuild = (db: ReturnType<typeof open>, id: number, model: string) =>
  db.prepare("INSERT INTO runs (at,project,kind,ticket,model,ok,reason) VALUES (?,?,?,?,?,0,'error')").run(new Date().toISOString(), "shop", "build", id, model)

test("1: Jev picks one of autoModels for an auto size; the pick is kept and shown", async () => {
  const db = open(":memory:")
  await withConfig(cfg(true), async () => {
    const t = ticket(db)
    assert.match(modelLine(db, t), /model: auto, picked before the first build/)
    const r = await pickModel(db, t, { fetcher: jev("opus", 0.91) })
    assert.deepEqual(r, { model: "opus", log: "model opus (Jev 0.91)" })
    assert.equal((await pickModel(db, t, { fetcher: never }))?.model, "opus", "no second question")
    assert.equal(modelFor(db, t), "opus")
    assert.match(modelLine(db, t), /model: opus, picked by Jev \(confidence 0\.91\)/)
    assert.match(await showText(db, t.id, "short"), /  branch: -\n  model: opus, picked by Jev \(confidence 0\.91\)\n  note:/)
  })
})

test("1: autoModels is the list Jev chooses from; an answer outside it is the fallback", async () => {
  const db = open(":memory:")
  await withConfig(cfg(true, { autoModels: ["haiku", "sonnet"], autoFallback: "haiku" }), async () => {
    assert.equal((await pickModel(db, ticket(db), { fetcher: jev("sonnet", 0.95) }))?.model, "sonnet")
    assert.equal((await pickModel(db, ticket(db), { fetcher: jev("opus", 0.95) }))?.model, "haiku")
  })
})

test("2: Jev unsure (under jevModelFloor, default 0.8) or an error is the fallback model, and show says why", async () => {
  const db = open(":memory:")
  await withConfig(cfg(true), async () => {
    const a = ticket(db)
    assert.equal((await pickModel(db, a, { fetcher: jev("opus", 0.62) }))?.model, "sonnet")
    assert.match(modelLine(db, a), /model: sonnet, fallback: Jev was unsure \(0\.62, needs 0\.80\)/)
    assert.equal((await pickModel(db, ticket(db), { fetcher: jev("opus", 0.8) }))?.model, "opus", "at the floor counts")
    const b = ticket(db)
    assert.equal((await pickModel(db, b, { fetcher: (async () => new Response("no", { status: 500 })) as unknown as typeof fetch }))?.model, "sonnet")
    assert.match(modelLine(db, b), /model: sonnet, fallback: Jev did not answer/)
  })
  await withConfig(cfg(true, { jevModelFloor: 0.95, autoFallback: "haiku" }), async () => {
    assert.equal((await pickModel(db, ticket(db), { fetcher: jev("opus", 0.9) }))?.model, "haiku", "floor and fallback are settings")
  })
})

test("3: a failed build on sonnet moves the ticket up to opus for its next build, once, logged", async () => {
  const db = open(":memory:")
  await withConfig(cfg(false), async () => {
    const t = ticket(db)
    assert.equal((await pickModel(db, t))?.model, "sonnet")
    assert.equal((await pickModel(db, t))?.log, undefined, "nothing failed: same model, nothing logged")
    failBuild(db, t.id, "sonnet")
    assert.deepEqual(await pickModel(db, t), { model: "opus", log: "model sonnet → opus: build failed on sonnet" })
    assert.match(modelLine(db, t), /model: opus, moved up from sonnet after a failed build/)
    failBuild(db, t.id, "opus")
    assert.equal((await pickModel(db, t))?.model, "opus", "opus is the top: no further step")
  })
})

test("3: a retry after a failed review or Tester check moves up too; the first pick never does", async () => {
  const db = open(":memory:")
  await withConfig(cfg(false), async () => {
    const first = ticket(db)
    assert.equal((await pickModel(db, first, { retried: true }))?.model, "sonnet", "a pick made now has not failed yet")
    const t = ticket(db)
    await pickModel(db, t)
    const r = await pickModel(db, t, { retried: true })
    assert.equal(r?.model, "opus")
    assert.match(modelLine(db, t), /moved up from sonnet after a failed review/)
  })
})

test("3: a fixed-model size is untouched: no pick, no show line, no move", async () => {
  const db = open(":memory:")
  await withConfig(cfg(true), async () => {
    const t = ticket(db, "shop", smallest())
    assert.equal(await pickModel(db, t, { fetcher: never, retried: true }), undefined)
    assert.equal(modelLine(db, t), "")
    assert.doesNotMatch(await showText(db, t.id, "short"), /model:/)
    assert.equal(modelFor(db, t), baseConfig().sizes[0].model)
  })
})

test("6: off (default) = auto acts as the fallback model and Jev is never asked; on = Jev asked; a project's jev_model wins; jev: off never sends text", async () => {
  const db = open(":memory:")
  await withConfig(cfg(false), async () => {
    const t = ticket(db)
    assert.deepEqual(await pickModel(db, t, { fetcher: never }), { model: "sonnet", log: "model sonnet (fallback: Jev model picks are off)" })
    assert.match(modelLine(db, t), /model: sonnet, fallback: Jev model picks are off/)
    assert.equal((await pickModel(db, ticket(db, "optin"), { fetcher: jev("opus", 0.9) }))?.model, "opus", "project jev_model: on")
  })
  await withConfig(cfg(true), async () => {
    assert.equal((await pickModel(db, ticket(db, "optout"), { fetcher: never }))?.model, "sonnet", "project jev_model: off")
    assert.equal((await pickModel(db, ticket(db, "blog"), { fetcher: never }))?.model, "sonnet", "project jev: off")
  })
  await withConfig(cfg(false, { autoFallback: "haiku" }), async () => assert.equal((await pickModel(db, ticket(db), { fetcher: never }))?.model, "haiku"))
})

test("dobby.md: jev_model and model=auto in a size_ line raise no warning; a wrong value does", () => {
  assert.deepEqual(metaIssues({ jev_model: "on", [`size_${AUTO}`]: "model=auto" }), [])
  assert.match(metaIssues({ jev_model: "maybe" }).join(), /jev_model: got "maybe"; allowed: on, off/)
})

test("usage report: one line compares cost and fix rounds by chosen model; none without auto picks", async () => {
  const db = open(":memory:")
  assert.doesNotMatch(report(db, 1), /Auto model picks/)
  await withConfig(cfg(false), async () => {
    const a = ticket(db),
      b = ticket(db)
    await pickModel(db, a)
    await pickModel(db, b)
    failBuild(db, b.id, "sonnet")
    await pickModel(db, b) // moved up
    const run = db.prepare("INSERT INTO runs (at,project,kind,ticket,model,ok,cost_usd) VALUES (?,?,?,?,?,1,?)")
    run.run(new Date().toISOString(), "shop", "build", a.id, "sonnet", 0.5)
    run.run(new Date().toISOString(), "shop", "build", b.id, "opus", 1.5)
    addTicket(db, { project: "shop", title: "fix round", onto: `dobby/${a.id}` })
    const line = report(db, 1)
      .split("\n")
      .find((l) => l.startsWith("Auto model picks"))
    assert.match(
      line!,
      /^Auto model picks: (sonnet 1 ticket, \$0\.50 a build, 1\.0 fix rounds a ticket · opus 1 ticket, \$0\.75 a build|opus 1 ticket, \$0\.75 a build · sonnet 1 ticket, \$0\.50 a build, 1\.0 fix rounds a ticket) · 1 moved up$/,
    )
  })
})
