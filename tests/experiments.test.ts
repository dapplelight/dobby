// Experiments part 1 (#1798): arms are assigned by a stable, balanced hash; scope limits who takes part; an arm's overrides reach only its own ticket's runs;
// runs.experiment records the arm; protected keys need allowProtected. Offline, temp files only.
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-exp-`)
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/keys`
process.env.DOBBY_CONFIG = `${dir}/config.json`
const { open, logRun } = await import("../src/db.ts")
const { baseConfig, config, loadConfig, setConfig } = await import("../src/config.ts")
const X = await import("../src/experiments.ts")
const { claude, loadRole } = await import("../src/lib.ts")

type Exp = NonNullable<ReturnType<typeof baseConfig>["experiments"]>[number]
const exp = (o: Partial<Exp> = {}): Exp => ({
  name: "retries",
  arms: [
    { name: "one", set: { retryLimit: 1 } },
    { name: "five", set: { retryLimit: 5 } },
  ],
  ...o,
})
const use = (...e: Exp[]) => setConfig({ ...baseConfig(), experiments: e })
let n = 0
const ticket = (db: any, o: { project?: string; size?: string; onto?: string | null } = {}) =>
  Number(
    db
      .prepare("INSERT INTO tickets (project,title,status,size,onto,created_at,updated_at) VALUES (?,?,?,?,?,datetime('now'),datetime('now'))")
      .run(o.project ?? "tally", `Add thing ${++n}`, "ready", o.size ?? "S", o.onto ?? null).lastInsertRowid,
  )
const label = (db: any, id: number) => (db.prepare("SELECT experiment FROM tickets WHERE id=?").get(id) as { experiment: string | null }).experiment

test("assignment is stable (the same id always gets the same arm) and fixed across retries", () => {
  const e = exp({ arms: [{ name: "a" }, { name: "b" }, { name: "c" }] })
  for (const id of [1, 2, 3, 99, 12345]) assert.equal(X.pickArm(e, id), X.pickArm(e, id))
  const db = open(":memory:")
  use(e)
  const id = ticket(db)
  const first = X.assigned(db, id)!.label
  for (let i = 0; i < 5; i++) assert.equal(X.assigned(db, id)!.label, first)
  assert.equal(label(db, id), first)
  // the stored arm survives a config edit that reorders or adds arms
  use({ ...e, arms: [{ name: "z" }, ...e.arms] })
  assert.equal(X.assigned(db, id)!.label, first)
})

test("assignment is balanced: the plain hash splits evenly, and live counts keep arms within one ticket of each other", () => {
  const e = exp({ arms: [{ name: "a" }, { name: "b" }, { name: "c" }] })
  const hits: Record<string, number> = { a: 0, b: 0, c: 0 }
  for (let id = 1; id <= 3000; id++) hits[X.pickArm(e, id)!]++
  for (const v of Object.values(hits)) assert.ok(v > 900 && v < 1100, `plain hash split ${JSON.stringify(hits)}`)
  const db = open(":memory:")
  use(e)
  for (let i = 0; i < 20; i++) X.assigned(db, ticket(db))
  const per = (db.prepare("SELECT experiment, COUNT(*) c FROM tickets GROUP BY experiment").all() as { c: number }[]).map((r) => r.c)
  assert.equal(per.length, 3)
  assert.ok(Math.max(...per) - Math.min(...per) <= 1, `counts ${per}`)
})

test("scope: project, size, kind and percent decide who takes part", () => {
  const db = open(":memory:")
  use(exp({ scope: { projects: ["tally"], sizes: ["S", "M"], kinds: ["ticket"] } }))
  assert.ok(X.assigned(db, ticket(db, { project: "tally", size: "M" })))
  assert.equal(X.assigned(db, ticket(db, { project: "shopfront" })), null, "other project")
  assert.equal(X.assigned(db, ticket(db, { size: "XL" })), null, "other size")
  assert.equal(X.assigned(db, ticket(db, { onto: "https://x/pull/1" })), null, "a fix is not a ticket")
  use(exp({ scope: { kinds: ["fix"] } }))
  assert.ok(X.assigned(db, ticket(db, { onto: "https://x/pull/2" })))
  const e = exp({ scope: { percent: 30 } })
  let inn = 0
  for (let id = 1; id <= 2000; id++) if (X.pickArm(e, id)) inn++
  assert.ok(inn > 500 && inn < 700, `percent 30 took ${inn} of 2000`)
  assert.equal(X.pickArm(exp({ scope: { percent: 0 } }), 7), null)
  assert.ok(X.pickArm(exp({ scope: { percent: 100 } }), 7))
})

test("a stopped experiment assigns nobody and its tickets run unchanged", () => {
  const db = open(":memory:")
  use(exp())
  const id = ticket(db)
  assert.ok(X.assigned(db, id))
  use(exp({ stopped: true }))
  assert.equal(X.assigned(db, id), null)
  assert.equal(X.assigned(db, ticket(db)), null)
})

test("overrides apply only to the assigned ticket's runs, and runs.experiment records the arm", async () => {
  const db = open(":memory:")
  use(exp({ scope: { projects: ["tally"] } }))
  const mine = ticket(db),
    other = ticket(db, { project: "shopfront" })
  const arm = X.assigned(db, mine)!
  const want = arm.arm.set!.retryLimit
  assert.equal(config().retryLimit, undefined, "outside any ticket")
  await X.withExperiment(db, mine, "build", async () => {
    await Promise.resolve()
    assert.equal(config().retryLimit, want)
    logRun(db, { project: "tally", kind: "build", ticket: mine, ok: true })
    logRun(db, { project: "tally", kind: "build", ticket: 9999, ok: true }) // another ticket's run inside the scope: not labelled
  })
  await X.withExperiment(db, other, "build", async () => {
    assert.equal(config().retryLimit, undefined, "out of scope")
    logRun(db, { project: "shopfront", kind: "build", ticket: other, ok: true })
  })
  logRun(db, { project: "tally", kind: "build", ticket: mine, ok: true }) // after the scope ends, with no arm active: no label
  assert.equal(config().retryLimit, undefined, "after the ticket's run")
  const rows = db.prepare("SELECT ticket, experiment FROM runs ORDER BY id").all() as { ticket: number; experiment: string | null }[]
  assert.deepEqual(
    rows.map((r) => r.experiment),
    [arm.label, null, null, null],
  )
  assert.equal(rows[0].ticket, mine)
})

test("claude() applies the ticket's arm to the run it makes and labels the run row", async () => {
  const db = open(":memory:")
  use(exp())
  const id = ticket(db),
    a = X.assigned(db, id)!
  let seen: number | undefined
  const r = await claude(
    db,
    { project: "tally", kind: "build", ticket: id, model: "sonnet", prompt: "x" },
    async (d, o) => {
      seen = config().retryLimit
      logRun(d, { project: o.project, kind: o.kind, ticket: o.ticket, ok: true })
      return { ok: true, text: "" }
    },
    async () => {},
  )
  assert.equal(r.ok, true)
  assert.equal(seen, a.arm.set!.retryLimit)
  assert.equal((db.prepare("SELECT experiment FROM runs").get() as { experiment: string }).experiment, a.label)
})

test("scope.roles: config overrides reach only runs of those kinds", async () => {
  const db = open(":memory:")
  use(exp({ scope: { roles: ["build"] } }))
  const id = ticket(db)
  const want = X.assigned(db, id)!.arm.set!.retryLimit
  await X.withExperiment(db, id, "check", () => assert.equal(config().retryLimit, undefined))
  await X.withExperiment(db, id, undefined, () => assert.equal(config().retryLimit, undefined))
  await X.withExperiment(db, id, "build", () => assert.equal(config().retryLimit, want))
})

test("scope.roles: a role read inside withExperiment for its kind gets the arm's model; outside, the base one", async () => {
  const db = open(":memory:")
  use(
    exp({
      arms: [
        { name: "x", set: { "models.builder": "opus" } },
        { name: "y", set: { "models.builder": "opus" } },
      ],
      scope: { roles: ["build"] },
    }),
  )
  const id = ticket(db)
  const base = loadRole("builder").meta.model
  assert.equal(
    X.withExperiment(db, id, undefined, () => loadRole("builder").meta.model),
    base,
    "tick-level work sees the base config",
  )
  assert.equal(
    X.withExperiment(db, id, "check", () => loadRole("builder").meta.model),
    base,
  )
  assert.equal(
    X.withExperiment(db, id, "build", () => loadRole("builder").meta.model),
    "opus",
  )
})

test("an arm can set several keys at once, by dot path", async () => {
  const db = open(":memory:")
  use(
    exp({
      arms: [
        { name: "x", set: { retryLimit: 2, "pacing.weekCap": 50, "models.builder": "opus" } },
        { name: "y", set: { retryLimit: 3, "pacing.weekCap": 60, "models.builder": "haiku" } },
      ],
    }),
  )
  const seen = new Set<string>()
  for (let i = 0; i < 6; i++) {
    // the arms alternate, so both are met
    const id = ticket(db),
      x = X.assigned(db, id)!.arm.name === "x"
    seen.add(String(x))
    await X.withExperiment(db, id, "build", () => {
      assert.equal(config().retryLimit, x ? 2 : 3)
      assert.equal(config().pacing?.weekCap, x ? 50 : 60)
      assert.equal(config().models?.builder, x ? "opus" : "haiku")
    })
  }
  assert.equal(seen.size, 2)
})

test("protected keys are refused without allowProtected, and allowed with it", () => {
  const prot = exp({ arms: [{ name: "a", set: { "build.sandboxSteps": "off" } }, { name: "b" }] })
  assert.match(X.refusal(prot)!, /protected key build\.sandboxSteps: needs allowProtected/)
  for (const k of ["safety.preset", "safety.rules", "github.mergeMethod", "mergeChecks", "review.requireCheck", "paths.data", "billing.mode", "app.appId", "clientNames", "clientProjects"])
    assert.match(X.refusal(exp({ arms: [{ name: "a", set: { [k]: "x" } }, { name: "b" }] }))!, /protected/, k)
  assert.equal(X.refusal({ ...prot, allowProtected: true }), null)
  const db = open(":memory:")
  use(prot)
  assert.equal(X.assigned(db, ticket(db)), null, "a refused experiment assigns nobody")
  use({ ...prot, allowProtected: true })
  assert.ok(X.assigned(db, ticket(db)))
  assert.match(X.refusal(exp({ arms: [{ name: "a", set: { noSuchKey: 1 } }, { name: "b" }] }))!, /unknown setting noSuchKey/)
  assert.match(X.refusal(exp({ arms: [{ name: "a", set: { retryLimit: "many" } }, { name: "b" }] }))!, /retryLimit/)
})

test("the checked-in config file cannot unlock protected keys", () => {
  const repo = `${dir}/repo.json`
  writeFileSync(repo, JSON.stringify({ experiments: [{ ...exp({ arms: [{ name: "a", set: { "safety.preset": "autonomous" } }, { name: "b" }] }), allowProtected: true }] }))
  const e = loadConfig({ repo, private: null }).config.experiments![0]
  assert.equal(e.allowProtected, false)
  assert.match(X.refusal(e)!, /protected/)
})

test("guardMode is protected: an experiment arm cannot set it without allowProtected", () => {
  assert.match(X.refusal(exp({ arms: [{ name: "a", set: { guardMode: "denylist" } }, { name: "b" }] }))!, /protected/)
})

test("the checked-in config file can set guardMode allowlist but not loosen it to denylist", () => {
  const repo = `${dir}/guard-repo.json`
  writeFileSync(repo, JSON.stringify({ guardMode: "denylist" }))
  assert.equal(loadConfig({ repo, private: null }).config.guardMode, undefined)
  writeFileSync(repo, JSON.stringify({ guardMode: "allowlist" }))
  assert.equal(loadConfig({ repo, private: null }).config.guardMode, "allowlist")
})

test("an arm can swap a role file or change text in a role's prompt, for its own ticket only", async () => {
  const db = open(":memory:")
  const swapFile = `${dir}/builder-b.md`
  writeFileSync(swapFile, "---\nname: builder\nmodel: opus\n---\nYou are the variant builder.")
  const plain = loadRole("builder").body
  use(
    exp({
      arms: [
        { name: "file", roles: { builder: swapFile } },
        { name: "text", prompt: { builder: [{ find: "ONE ticket", replace: "TWO tickets" }] } },
      ],
    }),
  )
  const seen = new Set<string>()
  for (let i = 0; i < 12; i++) {
    const id = ticket(db)
    await X.withExperiment(db, id, undefined, () => {
      const r = loadRole("builder")
      if (X.assigned(db, id)!.arm.name === "file") {
        assert.equal(r.body, "You are the variant builder.")
        assert.equal(r.meta.model, "opus")
      } else {
        assert.match(r.body, /TWO tickets/)
        assert.doesNotMatch(r.body, /ONE ticket/)
      }
      seen.add(X.assigned(db, id)!.arm.name)
    })
  }
  assert.equal(seen.size, 2)
  assert.equal(loadRole("builder").body, plain, "outside an experiment the role is unchanged")
  assert.match(X.refusal(exp({ arms: [{ name: "a", roles: { builder: `${dir}/nope.md` } }, { name: "b" }] }))!, /role file .* not found/)
})

test("experiment add | list | stop write and read the private config file", () => {
  const db = open(":memory:")
  const file = `${dir}/cli.json`
  writeFileSync(file, JSON.stringify({ timezone: "UTC" }))
  const json = JSON.stringify({
    name: "cap",
    arms: [
      { name: "lo", set: { retryLimit: 1 } },
      { name: "hi", set: { retryLimit: 4 } },
    ],
    scope: { percent: 50 },
  })
  assert.match(X.addExperiment(json, { file }), /experiment cap added: 2 arms/)
  assert.throws(() => X.addExperiment(json, { file }), /already exists/)
  assert.throws(() => X.addExperiment(JSON.stringify({ name: "solo", arms: [{ name: "only" }] }), { file }), /arms/)
  const prot = JSON.stringify({ name: "box", arms: [{ name: "a", set: { "safety.preset": "autonomous" } }, { name: "b" }] })
  assert.throws(() => X.addExperiment(prot, { file }), /needs allowProtected/)
  assert.match(X.addExperiment(prot, { file, allowProtected: true }), /experiment box added/)
  const saved = JSON.parse(readFileSync(file, "utf8"))
  assert.equal(saved.timezone, "UTC", "the rest of the file is kept")
  assert.deepEqual(
    saved.experiments.map((e: Exp) => e.name),
    ["cap", "box"],
  )
  assert.equal(saved.experiments[1].allowProtected, true)
  const cfg = loadConfig({ private: file, repo: `${dir}/none.json` }).config
  assert.match(X.listExperiments(db, cfg), /cap {2}running {2}tickets: lo 0, hi 0 {2}scope: percent=50/)
  assert.match(X.stopExperiment("cap", { file }), /stopped/)
  assert.throws(() => X.stopExperiment("nope", { file }), /no experiment nope/)
  assert.match(X.listExperiments(db, loadConfig({ private: file, repo: `${dir}/none.json` }).config), /cap {2}stopped/)
})

test("experiments with separate scope.roles both take the same ticket, and each run row carries its own arm", async () => {
  const db = open(":memory:")
  use(
    exp({
      name: "b",
      arms: [
        { name: "x", set: { retryLimit: 1 } },
        { name: "y", set: { retryLimit: 5 } },
      ],
      scope: { roles: ["build"] },
    }),
    exp({
      name: "r",
      arms: [
        { name: "x", set: { retryLimit: 2 } },
        { name: "y", set: { retryLimit: 6 } },
      ],
      scope: { roles: ["review"] },
    }),
    exp({ name: "all", arms: [{ name: "x" }, { name: "y" }] }), // no roles: overlaps both, so it never joins a ticket that holds one
  )
  const id = ticket(db),
    got = X.assignments(db, id)
  assert.deepEqual(
    got.map((a) => a.exp.name),
    ["b", "r"],
  )
  assert.equal(label(db, id), got.map((a) => a.label).join(","))
  assert.deepEqual(
    X.assignments(db, id).map((a) => a.label),
    got.map((a) => a.label),
    "stable on a second look",
  )
  await X.withExperiment(db, id, "build", () => {
    assert.equal(config().retryLimit, got[0].arm.set!.retryLimit)
    logRun(db, { project: "tally", kind: "build", ticket: id, ok: true })
  })
  await X.withExperiment(db, id, "review", () => {
    assert.equal(config().retryLimit, got[1].arm.set!.retryLimit)
    logRun(db, { project: "tally", kind: "review", ticket: id, ok: true })
  })
  await X.withExperiment(db, id, "check", () => {
    assert.equal(config().retryLimit, undefined)
    logRun(db, { project: "tally", kind: "check", ticket: id, ok: true })
  })
  assert.deepEqual(
    (db.prepare("SELECT kind, experiment FROM runs ORDER BY id").all() as { kind: string; experiment: string | null }[]).map((r) => r.experiment),
    [got[0].label, got[1].label, null],
  )
})

test("experiment list warns when a running experiment got no ticket in 24 hours while tickets were built", () => {
  const db = open(":memory:")
  use(exp({ name: "busy" }), exp({ name: "quiet", scope: { projects: ["nowhere"] } }))
  const id = ticket(db)
  X.assigned(db, id)
  X.withExperiment(db, id, "build", () => logRun(db, { project: "tally", kind: "build", ticket: id, ok: true }))
  const out = X.listExperiments(db, baseConfig()).split("\n")
  assert.equal(out.filter((l) => l.includes("⚠")).length, 1)
  assert.match(out[out.findIndex((l) => l.startsWith("quiet")) + 1], /⚠ no ticket joined in the last 24 hours while 1 ticket was built/)
  assert.ok(!X.listExperiments(db, baseConfig(), new Date(Date.now() + 2 * 864e5)).includes("⚠"), "no builds in the window: no warning")
})
