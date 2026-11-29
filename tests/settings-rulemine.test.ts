// review.* rule-mining settings that no other test names: ruleMiningDays, ruleMiningSimilarity, ruleMiningNoisePct, ruleMiningCleanPrs, failureRuleDays.
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-settings-rulemine-`)
process.env.HOME = dir
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/none.txt`
process.env.JEV_API_KEY = ""
const { open, logStep } = await import("../src/db.ts")
const { mineRules, failureRules, cluster } = await import("../src/rulemine.ts")
const { DEFAULTS } = await import("../src/reviewer/settings.ts")
type Settings = import("../src/reviewer/settings.ts").Settings

const NOW = Date.parse("2026-11-01T12:00:00Z")
const DAY = 86_400_000
const REPO = "acme/widgets"
const repo = { slug: REPO, dir: "/nowhere", base: "main", project: "widgets" }
const RULE = "Never mutate frozen configuration objects directly"

type World = { comments?: { pr: number; body: string }[]; merged?: number[]; fires?: number[] }
/** A repo where the comments sit on src/d0/file.ts; PRs 1-99 touch it, merged PRs (100+) touch it only when listed in `fires`. */
function world(o: World = {}) {
  const calls: string[][] = []
  const comments = o.comments ?? [1, 2].map((pr) => ({ pr, body: RULE }))
  const run = (cmd: string, args: string[]) => {
    calls.push([cmd, ...args])
    const a = args.join(" ")
    if (cmd === "gh" && a.includes("pulls/comments")) return { ok: true, out: JSON.stringify(comments.map((c) => ({ ...c, path: "src/d0/file.ts", user: "alice" }))) }
    if (cmd === "gh" && a.startsWith("pr list") && a.includes("--state merged")) return { ok: true, out: (o.merged ?? [101, 102, 103]).join("\n") }
    if (cmd === "gh" && a.startsWith("pr list")) return { ok: true, out: "[]" }
    if (cmd === "gh" && args[0] === "pr" && args[1] === "diff") {
      const pr = Number(args[2]),
        f = pr < 100 || (o.fires ?? []).includes(pr) ? "src/d0/file.ts" : "docs/readme.md"
      return { ok: true, out: `diff --git a/${f} b/${f}\n--- a/${f}\n+++ b/${f}\n+change\n` }
    }
    return { ok: true, out: "" }
  }
  return { run, calls }
}
function harness(w: { run: (c: string, a: string[]) => { ok: boolean; out: string } }, s: Partial<Settings>) {
  const opened: { title: string; body: string; file: string }[] = [],
    now = NOW
  const deps = {
    run: w.run,
    settings: () => ({ ...DEFAULTS, ...s }) as Settings,
    now,
    open: (_r: unknown, o: { title: string; body: string; apply: (wt: string) => string | null }) => {
      const wt = mkdtempSync(`${dir}/wt-`)
      const err = o.apply(wt)
      const f = ["REVIEW.md", "CLAUDE.md"].find((x) => {
        try {
          readFileSync(`${wt}/${x}`)
          return true
        } catch {
          return false
        }
      })
      opened.push({ title: o.title, body: o.body, file: f ? readFileSync(`${wt}/${f}`, "utf8") : "" })
      return err ? { msg: err } : { msg: "ok", pr: `https://github.com/${REPO}/pull/${900 + opened.length}` }
    },
    word: async () => "Run the check before the build so a wrong type fails early.",
    send: async () => {},
  }
  return { deps, opened }
}

test("review.ruleMiningDays: comments and reverts are read from this many days back (default 28)", async () => {
  const since = (w: ReturnType<typeof world>) => w.calls.find((c) => c.join(" ").includes("pulls/comments"))!.find((a) => a.startsWith("since="))
  const def = world()
  await mineRules(open(":memory:"), harness(def, { ruleMining: "enforce" }).deps, [repo])
  assert.equal(since(def), `since=${new Date(NOW - 28 * DAY).toISOString()}`)
  const two = world(),
    h = harness(two, { ruleMining: "enforce", ruleMiningDays: 14 })
  await mineRules(open(":memory:"), h.deps, [repo])
  assert.equal(since(two), `since=${new Date(NOW - 14 * DAY).toISOString()}`)
  assert.match(h.opened[0].body, /repeat across at least 2 PRs in the last 14 days/)
})

test("review.ruleMiningSimilarity: two comments become one rule only when their words overlap this much", async () => {
  const a = "Always escape rendered markdown headings before output",
    b = "Always escape markdown headings inside templates"
  const items = [
    { pr: 1, kind: "comment" as const, text: a },
    { pr: 2, kind: "comment" as const, text: b },
  ]
  assert.deepEqual(
    cluster(items, 0.3).map((g) => g.length),
    [2],
    "overlap is above 0.3",
  )
  assert.deepEqual(
    cluster(items, 0.9).map((g) => g.length),
    [1, 1],
    "but nowhere near 0.9",
  )
  const comments = [
    { pr: 1, body: a },
    { pr: 2, body: b },
  ]
  const loose = harness(world({ comments }), { ruleMining: "enforce" })
  assert.match((await mineRules(open(":memory:"), loose.deps, [repo]))[0], /1 review rule\(s\) proposed/)
  const strict = harness(world({ comments }), { ruleMining: "enforce", ruleMiningSimilarity: 0.9 })
  assert.deepEqual(await mineRules(open(":memory:"), strict.deps, [repo]), [], "each comment alone is one PR, under ruleMiningMinPrs")
  assert.equal(strict.opened.length, 0)
})

test("review.ruleMiningNoisePct: a rule is dropped when its trigger fires on more than this % of recent clean PRs", async () => {
  const w = () => world({ merged: [101, 102, 103], fires: [101] }) // fires on 1 of 3 = 33%
  const dropped = await mineRules(open(":memory:"), harness(w(), { ruleMining: "enforce" }).deps, [repo]) // default 20
  assert.deepEqual(dropped, [`${REPO}: dropped a rule, its trigger fires on 1 of 3 recent PRs with no such complaint`])
  const lenient = harness(w(), { ruleMining: "enforce", ruleMiningNoisePct: 40 })
  assert.match((await mineRules(open(":memory:"), lenient.deps, [repo]))[0], /1 review rule\(s\) proposed/)
  assert.equal(lenient.opened.length, 1)
})

test("review.ruleMiningCleanPrs: the noise check reads this many recent merged PRs without the complaint (default 10)", async () => {
  const merged = [101, 102, 103, 104, 105, 106, 107, 108, 109, 110]
  const limit = (w: ReturnType<typeof world>) => {
    const c = w.calls.find((x) => x.join(" ").includes("--state merged"))!
    return c[c.indexOf("--limit") + 1]
  }
  const def = world({ merged, fires: [101, 102] }) // 2 of 10 = 20%, not over the default 20
  const kept = harness(def, { ruleMining: "enforce" })
  assert.match((await mineRules(open(":memory:"), kept.deps, [repo]))[0], /1 review rule\(s\) proposed/)
  assert.equal(limit(def), "12", "10 clean PRs plus the 2 that drew the complaint")
  const five = world({ merged, fires: [101, 102] }) // the first 5 clean PRs: 2 of 5 = 40%
  const out = await mineRules(open(":memory:"), harness(five, { ruleMining: "enforce", ruleMiningCleanPrs: 5 }).deps, [repo])
  assert.deepEqual(out, [`${REPO}: dropped a rule, its trigger fires on 2 of 5 recent PRs with no such complaint`])
  assert.equal(limit(five), "7")
})

test("review.failureRuleDays: verify failures older than this many days are not counted (default 28)", async () => {
  const reason = "tsc: error TS2322 Type string is not assignable to type number in cart total"
  const seed = () => {
    const db = open(":memory:")
    ;[
      [1, 1],
      [2, 10],
      [3, 20],
    ].forEach(([ticket, age]) => {
      const at = new Date(NOW - age * DAY).toISOString()
      db.prepare("INSERT INTO tickets (id, project, title, created_at, updated_at) VALUES (?,?,?,?,?)").run(ticket, "widgets", `t${ticket}`, at, at)
      logStep(db, { ticket, kind: "verify", ok: false, reason }, at)
    })
    return db
  }
  const run = async (s: Partial<Settings>) => {
    const h = harness(world(), { failureRules: "enforce", ...s })
    const out = await failureRules(seed(), h.deps, [repo])
    return { out, opened: h.opened }
  }
  const def = await run({})
  assert.match(def.out[0], /1 failure rule\(s\) proposed/)
  assert.match(def.opened[0].body, /Seen in tickets #1, #2, #3/)
  assert.match(def.opened[0].body, /in the last 28 days/)
  const three = await run({ failureRuleDays: 21 })
  assert.match(three.opened[0].body, /Seen in tickets #1, #2, #3/)
  const two = await run({ failureRuleDays: 14 })
  assert.deepEqual(two.out, [], "only tickets 1 and 2 are inside 14 days: under failureRuleMinTickets 3")
  assert.equal((await run({ failureRuleDays: 14, failureRuleMinTickets: 2 })).opened[0].body.includes("#3"), false)
  assert.deepEqual((await run({ failureRuleDays: 7 })).out, [])
})
