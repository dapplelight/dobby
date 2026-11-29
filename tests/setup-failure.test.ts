// #2328: setup failures (a login, a missing project, the repo's branch rules, a CI job GitHub never started, a full disk) wait; they do not fail the ticket.
import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-setup-failure-`)
process.env.DOBBY_DIR = `${dir}/data`
process.env.DOBBY_SECRETS = `${dir}/none`
const { open } = await import("../src/db.ts")
const { config, setConfig } = await import("../src/config.ts")
const L = await import("../src/lib.ts")
const S = await import("../src/setup-failure.ts")
const { waitChecks } = await import("../src/merge.ts")

const on = (extra: Record<string, unknown> = {}) => setConfig({ ...config(), paths: { ...config().paths, projects: `${dir}/projects` }, setupFailures: { enabled: true, ...extra } })
const mk = (db: ReturnType<typeof open>, project = "tally") => L.addTicket(db, { project, title: `Fix ${project} ${Math.random()}`, done_when: "", size: "S", priority: 50, goal: null }).id
const status = (db: ReturnType<typeof open>, id: number) => (db.prepare("SELECT status FROM tickets WHERE id=?").get(id) as { status: string }).status
const noGh = () => ({ ok: false, out: "" })

test("classify: the five causes, and a real failure is not one", () => {
  assert.equal(S.classifySetup("Couldn't read acme/shop#1249: HTTP 401: Bad credentials")!.id, "token")
  assert.equal(S.classifySetup("Can't: acme/league has no Dobby project (no dobby.md for its clone)")!.repo, "acme/league")
  assert.equal(S.classifySetup("ship: GraphQL: the base branch policy prohibits the merge https://github.com/acme/widgets/pull/9", undefined, noGh)!.id, "rule")
  assert.equal(S.classifySetup("GitHub never started the checks on acme/widgets (billing or capacity)")!.id, "ci")
  assert.equal(S.classifySetup("error: failed to copy trust settings of system certificate")!.quiet, true)
  assert.equal(S.classifySetup("2 tests failed: expected 3, got 4"), null)
  assert.equal(S.classifySetup("tests failed: expected 200, got HTTP 401"), null, "a Tester note that mentions a 401 is a ticket failure")
  assert.equal(S.classifySetup("auth test: Bad credentials not rejected"), null)
})

test("off by default: a 401 fails the ticket as before", () => {
  setConfig({ ...config(), setupFailures: undefined })
  const db = open(":memory:"),
    id = mk(db)
  L.setTicket(db, id, { status: "failed", note: "Couldn't read acme/widgets#4: HTTP 401: Bad credentials" })
  assert.equal(status(db, id), "failed")
})

test("1: a setup failure waits, one card per cause, and the ticket is queued again once the cause clears", async () => {
  on()
  const db = open(":memory:"),
    a = mk(db),
    b = mk(db)
  for (const id of [a, b]) L.setTicket(db, id, { status: "failed", note: "No auto-fix round could start: Couldn't read acme/widgets#4: HTTP 401: Bad credentials" })
  assert.equal(status(db, a), "waiting")
  assert.equal(status(db, b), "waiting")
  const sent: string[] = []
  const say = async (t: string) => {
    sent.push(t)
  }
  await S.setupCards(db, say)
  await S.setupCards(db, say)
  assert.equal(sent.length, 1, "one card for two tickets, not repeated")
  assert.equal(
    sent[0],
    "🩺 Setup problem: GitHub rejected the token for acme/widgets (HTTP 401).\n2 tickets are waiting in tally. They start again on their own once this is fixed.\nRun: dobby review app",
  )
  await S.releaseSetup(db, { probe: () => false, say, now: Date.now() + 9e9 })
  assert.equal(status(db, a), "waiting", "the probe says it is still broken")
  await S.releaseSetup(db, { probe: () => true, say })
  assert.equal(status(db, a), "ready")
  assert.equal(status(db, b), "ready")
  assert.equal(sent[1], "✅ Setup problem fixed: GitHub rejected the token for acme/widgets (HTTP 401). 2 tickets are back in the queue.")
  assert.equal(S.openCauses(db).length, 0)
})

test("1: a cause with no test is tried again after retryMinutes, and a repeat failure sends no second card", async () => {
  on({ retryMinutes: 30 })
  const db = open(":memory:"),
    id = mk(db),
    t0 = Date.now()
  const fail = () => L.setTicket(db, id, { status: "failed", note: "ship: the base branch policy prohibits the merge https://github.com/acme/widgets/pull/9" })
  fail()
  assert.equal(status(db, id), "waiting")
  const sent: string[] = []
  await S.setupCards(db, async (t) => {
    sent.push(t)
  })
  assert.match(sent[0], /rule "the branch rules" blocks Dobby's merge\./)
  assert.match(sent[0], /Fix: https:\/\/github\.com\/acme\/widgets\/rules/)
  await S.releaseSetup(db, { now: t0 + 10 * 60_000 })
  assert.equal(status(db, id), "waiting", "too early")
  await S.releaseSetup(db, { now: t0 + 31 * 60_000 })
  assert.equal(status(db, id), "ready", "tried again")
  fail()
  assert.equal(status(db, id), "waiting")
  await S.setupCards(db, async (t) => {
    sent.push(t)
  })
  assert.equal(sent.length, 1, "told once while the cause stays open")
})

test("3: the rule that blocks the merge is read once per repo", () => {
  const db = open(":memory:"),
    calls: string[] = []
  const gh = (args: string[]) => {
    calls.push(args.join(" "))
    if (args[0] === "api" && args[1].endsWith("/rules/branches/main")) return { ok: true, out: JSON.stringify([{ type: "pull_request", ruleset_id: 7 }]) }
    if (args[1] === "repos/acme/widgets/rulesets/7") return { ok: true, out: "Protect main\n" }
    return { ok: args[1] === "repos/acme/widgets", out: "main\n" }
  }
  assert.equal(S.blockingRule(db, "acme/widgets", "", gh), "Protect main")
  const n = calls.length
  assert.equal(S.blockingRule(db, "acme/widgets", "", gh), "Protect main")
  assert.equal(calls.length, n, "second read comes from kv")
})

test("4: under diskMinGb Dobby cleans its own folders first; still short = new builds pause with a card, back over = released", async () => {
  on()
  const db = open(":memory:"),
    id = mk(db)
  let free = 9,
    cleaned = 0
  const hold = () =>
    S.diskSetupHold(db, {
      free: () => free,
      clean: () => {
        cleaned++
        free += 1.5
      },
    })
  const h = hold()
  assert.equal(cleaned, 1)
  assert.match(h.why, /^disk: 10\.5 GB free, under the 15 GB floor/)
  assert.equal(h.first, true)
  assert.equal(hold().first, false, "the same hold is not new")
  const sent: string[] = []
  await S.setupCards(db, async (t) => {
    sent.push(t)
  })
  assert.equal(
    sent[0],
    "🩺 Setup problem: 12.0 GB free, under the 15 GB floor. New builds paused; Dobby cleared 1.5 GB of its own worktrees and temp files.\nFix: free space; builds resume by themselves.",
  )
  void id
  free = 40
  assert.deepEqual(hold(), { why: "", first: false }, "enough space: builds go")
  await S.releaseSetup(db, {
    probe: (r) => (r.id === "disk" ? free >= 15 : undefined),
    say: async (t) => {
      sent.push(t)
    },
  })
  assert.match(sent[1], /^✅ Setup problem fixed: 12\.0 GB free, under the 15 GB floor\. New builds paused; Dobby cleared 1\.5 GB of its own worktrees and temp files\.$/)
  assert.equal(S.openCauses(db).length, 0)
})

test("4: cleaning is enough = no pause, no card", () => {
  on()
  const db = open(":memory:")
  let free = 10
  assert.deepEqual(
    S.diskSetupHold(db, {
      free: () => free,
      clean: () => {
        free = 20
      },
    }),
    { why: "", first: false },
  )
  assert.equal(S.openCauses(db).length, 0)
})

test("5: bun's certificate error retries by itself (certRetries), then waits with a card", async () => {
  on({ certRetries: 2 })
  const db = open(":memory:"),
    id = mk(db),
    note = "install: error: failed to copy trust settings of system certificate"
  for (const n of [1, 2]) {
    L.setTicket(db, id, { status: "failed", note })
    assert.equal(status(db, id), "ready", `retry ${n}`)
  }
  assert.equal(S.openCauses(db).length, 0, "no card while retrying")
  L.setTicket(db, id, { status: "failed", note })
  assert.equal(status(db, id), "waiting")
  assert.match(S.openCauses(db)[0].cause, /still failing after 2 retries/)
})

test("5: a CI job GitHub never started is a setup failure; a failed job with steps is a real failure", async () => {
  on()
  const checks = JSON.stringify([{ name: "test", bucket: "fail", workflow: "CI", link: "https://github.com/acme/widgets/actions/runs/55/job/1" }])
  const gh = (steps: unknown[]) => async (_c: string, args: string[]) =>
    args[0] === "run" ? { ok: true, out: JSON.stringify({ jobs: [{ conclusion: "failure", steps }] }) } : { ok: true, out: checks }
  const never = await waitChecks(gh([]), "acme/widgets", 9, () => {})
  assert.equal(never.ok, false)
  assert.equal(never.transient, true)
  assert.match(never.out, /GitHub never started the checks on acme\/widgets/)
  assert.equal(S.classifySetup(never.out)!.id, "ci")
  const real = await waitChecks(gh([{ name: "npm test" }]), "acme/widgets", 9, () => {})
  assert.match(real.out, /^check failed: test \(CI\)/)
  setConfig({ ...config(), setupFailures: undefined })
  assert.match((await waitChecks(gh([]), "acme/widgets", 9, () => {})).out, /^check failed/, "off: as before")
})

test("6: retry's failed-the-same-way guard skips a setup failure, and keeps guarding a real one", () => {
  on()
  const db = open(":memory:"),
    id = mk(db)
  const fail = (note: string) => db.prepare("UPDATE tickets SET status='failed', note=? WHERE id=?").run(note, id)
  fail("Couldn't read acme/widgets#4: HTTP 401: Bad credentials")
  assert.match(L.queueTicket(db, id), /queued/)
  fail("Couldn't read acme/widgets#4: HTTP 401: Bad credentials")
  assert.match(L.queueTicket(db, id), /queued/, "second hand retry of a setup failure goes through")
  assert.equal(db.prepare("SELECT 1 FROM kv WHERE k=?").get(`fail-key:${id}`), undefined)
  fail("verify: 2 tests failed")
  L.queueTicket(db, id)
  fail("verify: 2 tests failed")
  assert.match(L.queueTicket(db, id), /failed the same way/)
  db.prepare("UPDATE tickets SET status='waiting' WHERE id=?").run(id)
  assert.match(L.queueTicket(db, id), /queued/, "a waiting ticket can be retried by hand")
})

test("2: a project whose repo sits outside the projects folder is found even when another clone of the same repo is inside it", async () => {
  const { mkdirSync } = await import("node:fs")
  const root = `${dir}/projects`,
    other = `${dir}/elsewhere/league`
  mkdirSync(`${root}/league-copy`, { recursive: true })
  mkdirSync(other, { recursive: true })
  process.env.DOBBY_PROJECTS = root
  const { projectFor } = await import("../src/graphs/review.ts")
  const r = () => ({ ok: true, out: "git@github.com:acme/league.git\n" }) // both folders have the same origin
  const projects = { cm: { name: "cm", repo: other } } as never
  assert.equal(projectFor("acme/league", r, projects)?.name, "cm")
})
