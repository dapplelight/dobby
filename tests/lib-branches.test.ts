// src/lib.ts decisions that no other test reached: project file parsing, the limit-reset reader and its hold, split limit, waits-on, hook hiding and putting back, confirm.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { afterEach, test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-lib-branches-`)
process.env.HOME = dir
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/s.txt`
process.env.DOBBY_PROJECTS = `${dir}/drafts`
writeFileSync(`${dir}/s.txt`, "")
mkdirSync(`${dir}/drafts`)
mkdirSync(`${dir}/projs`)
const { open } = await import("../src/db.ts")
const { config, setConfig } = await import("../src/config.ts")
const L = await import("../src/lib.ts")

const c0 = config()
afterEach(() => setConfig(c0))
setConfig({ ...c0, paths: { ...c0.paths, projects: `${dir}/projs` } })
const c1 = config()
afterEach(() => setConfig(c1))
const draft = (name: string, meta: string, body = "## Goal\nShip it.\n") => writeFileSync(`${dir}/drafts/${name}.md`, `---\n${meta}\n---\n${body}`)

test("project file: every front-matter line is read into the project, with the documented defaults when a line is missing", () => {
  draft("plain", "verify: npm test")
  const p = L.loadProjects().plain
  assert.deepEqual([p.base, p.install, p.verify, p.priority, p.jev, p.paused, p.ownerWords, p.scoutMerge, p.autoPromote], ["main", "true", "npm test", 5, true, false, true, "ask", true])
  assert.equal(p.repo, `${dir}/projs/plain`, "no repo line: the projects folder plus the name")
  assert.deepEqual([p.deploy_copy, p.areas, p.skills, p.sizes], [[], [], {}, {}])
  assert.equal(
    "confirmed" in p || "upstream" in p || "jevModel" in p || "splitMaxParts" in p || "overlapWait" in p || "rebaseFirst" in p || "shareDeps" in p || "cacheTtl" in p,
    false,
    "optional keys are absent, not undefined-valued",
  )
})

test("project file: switches, lists and numbers in the front matter", () => {
  draft(
    "full",
    [
      "confirmed: false",
      "repo: /srv/full",
      "base: develop",
      "upstream: acme/full",
      "install: npm ci",
      "verify: npm test",
      "priority: 9",
      "jev: off",
      "jev_model: on",
      "paused: true",
      "deploy: ./ship.sh",
      "deploy_dir: dist",
      "deploy_copy: a.txt, b.txt,,",
      "migrations: db/migrate",
      "areas: web, api",
      "related_repos: acme/lib, acme/ui",
      "scoped_verify: off",
      "owner_words: off",
      "scout_merge: auto",
      "auto_promote: off",
      "split_max_parts: 4",
      "overlap_wait: off",
      "verify_rebase_first: false",
      "share_deps: off",
      "cache_ttl: 5m",
      "build_skip_hooks: lint-hook, fmt-hook",
      "builder_commands: make, just",
      "skills_builder: tdd, review",
      "size_S: action=split",
    ].join("\n"),
  )
  const p = L.loadProjects().full
  assert.deepEqual(
    { ...p, rules: undefined, sizes: undefined },
    {
      name: "full",
      confirmed: false,
      repo: "/srv/full",
      base: "develop",
      upstream: "acme/full",
      install: "npm ci",
      verify: "npm test",
      priority: 9,
      jev: false,
      jevModel: true,
      paused: true,
      rules: undefined,
      deploy: "./ship.sh",
      deploy_dir: "dist",
      deploy_copy: ["a.txt", "b.txt"],
      migrations: "db/migrate",
      areas: ["web", "api"],
      scopedVerify: false,
      relatedRepos: ["acme/lib", "acme/ui"],
      ownerWords: false,
      scoutMerge: "auto",
      autoPromote: false,
      splitMaxParts: 4,
      overlapWait: false,
      rebaseFirst: false,
      shareDeps: "off",
      cacheTtl: "5m",
      buildSkipHooks: ["lint-hook", "fmt-hook"],
      builderCommands: ["make", "just"],
      skills: { builder: ["tdd", "review"] },
      device: undefined,
      sizes: undefined,
    },
  )
  assert.deepEqual(p.sizes, { S: { action: "split" } })
  assert.equal(p.rules, "## Goal\nShip it.")
  assert.equal(L.splitLimit("full"), 4, "split_max_parts of the project file")
  assert.equal(L.shareDepsMode(p), "off")
  assert.equal(L.rebaseFirst(p), false)
})

test("project file: a wrong-typed value is ignored, never half-applied", () => {
  draft(
    "odd",
    [
      "upstream: not a slug",
      "jev_model: maybe",
      "split_max_parts: lots",
      "overlap_wait: on",
      "verify_rebase_first: sometimes",
      "share_deps: copy",
      "cache_ttl: 1h",
      "scoped_verify: false",
      "scout_merge: whenever",
      "install: not needed (static site)",
    ].join("\n"),
  )
  const p = L.loadProjects().odd
  assert.deepEqual(
    [p.upstream, p.jevModel, p.splitMaxParts, p.overlapWait, p.rebaseFirst, p.shareDeps, p.cacheTtl, p.scopedVerify, p.scoutMerge, p.install],
    [undefined, undefined, undefined, undefined, undefined, undefined, undefined, false, "ask", "true"],
  )
})

test("splitLimit: the project line, else the config, else 3 (0 = never split)", () => {
  assert.equal(L.splitLimit("plain"), 3)
  assert.equal(L.splitLimit("no-such-project"), 3)
  setConfig({ ...c1, split: { maxParts: 5 } } as never)
  assert.equal(L.splitLimit("plain"), 5)
  assert.equal(L.splitLimit("full"), 4, "the project file wins over the config")
  draft("never", "split_max_parts: 0")
  assert.equal(L.splitLimit("never"), 0)
})

// ---- limit resets ----------------------------------------------------------------------------------------------------------------
const at = (y: number, mo: number, d: number, h = 0, mi = 0) => Date.UTC(y, mo - 1, d, h, mi)

test("limitResetAt: clock times in a named zone, today or tomorrow; dated times; the epoch form; unreadable = an hour from now", () => {
  const now = at(2026, 11, 29, 0, 0) // 05:30 in Kolkata
  assert.equal(L.limitResetAt("You've hit your limit · resets 3pm (Asia/Kolkata)", now), at(2026, 11, 29, 9, 30))
  assert.equal(L.limitResetAt("resets 3:30pm (Asia/Kolkata)", now), at(2026, 11, 29, 10, 0))
  assert.equal(L.limitResetAt("resets at 15:00 (UTC)", now), at(2026, 11, 29, 15), "24-hour form")
  assert.equal(L.limitResetAt("resets 12am (UTC)", now), at(2026, 11, 30, 0), "12am is midnight, and midnight today has passed")
  assert.equal(L.limitResetAt("resets 12pm (UTC)", now), at(2026, 11, 29, 12), "12pm is noon")
  assert.equal(L.limitResetAt("resets 3pm (Asia/Kolkata)", at(2026, 11, 29, 12)), at(2026, 11, 30, 9, 30), "3pm has passed today: tomorrow")
  assert.equal(L.limitResetAt("resets Nov 14, 9am (UTC)", at(2026, 11, 10)), at(2026, 11, 14, 9))
  assert.equal(L.limitResetAt("resets on Jan 2, 9am (UTC)", at(2026, 12, 30)), at(2027, 1, 2, 9), "a month name already behind us means next year")
  assert.equal(L.limitResetAt("resets Dec 25, 9am (UTC)", at(2026, 12, 1)), at(2026, 12, 1) + 3600_000, "more than 8 days away is not believed")
  assert.equal(L.limitResetAt("Claude AI usage limit reached|1762862400", now), 1762862400 * 1000)
  assert.equal(L.limitResetAt("you are out of messages", now), now + 3600_000)
  const machine = Intl.DateTimeFormat().resolvedOptions().timeZone
  assert.equal(L.limitResetAt("resets 3pm (Mars/Olympus)", now), L.limitResetAt(`resets 3pm (${machine})`, now), "an unknown zone reads in this machine's zone")
  assert.equal(L.limitResetAt("resets 3pm", now), L.limitResetAt(`resets 3pm (${machine})`, now), "no zone: this machine's zone")
})

test("noteLimitHit: records the hold with the limit's name; a longer hold stays; the cooldown can be turned off", () => {
  const now = at(2026, 11, 29)
  const row = (db: ReturnType<typeof open>) => (db.prepare("SELECT v FROM kv WHERE k='usage:limit-until'").get() as { v: string } | undefined)?.v
  const db = open(":memory:")
  assert.equal(L.noteLimitHit(db, "You've hit your weekly limit · resets 3pm (UTC)", now), at(2026, 11, 29, 15))
  assert.equal(row(db), `${at(2026, 11, 29, 15)}:weekly`)
  assert.equal(L.noteLimitHit(db, "limit reached · resets 1pm (UTC)", now), at(2026, 11, 29, 15), "an earlier reset does not shorten the hold")
  assert.equal(row(db), `${at(2026, 11, 29, 15)}:weekly`)
  assert.equal(L.noteLimitHit(db, "You've hit your 5-hour limit · resets 6pm (UTC)", now), at(2026, 11, 29, 18))
  assert.equal(row(db), `${at(2026, 11, 29, 18)}:5-hour`, "a later reset replaces it")
  assert.deepEqual(L.limitHold(db, now)!.until, at(2026, 11, 29, 18))
  assert.equal(L.limitHold(db, at(2026, 11, 29, 19)), null, "past the reset there is no hold")
  setConfig({ ...c1, pacing: { ...c1.pacing, limitCooldown: false } })
  const off = open(":memory:")
  assert.equal(L.noteLimitHit(off, "resets 3pm (UTC)", now), at(2026, 11, 29, 15))
  assert.equal(row(off), undefined, "the run still stops, nothing waits")
  assert.equal(L.noteLimitHit(off, "no reset time here", now), now + 3600_000)
})

// ---- waits on ----------------------------------------------------------------------------------------------------------------------
test("waitsOn: an unconfirmed project, one open parent, several open parents, a blocked title (unless queued by hand or blockedTitles is off)", () => {
  draft("fresh", "confirmed: false")
  const db = open(":memory:")
  const t = (project: string, title: string) => L.getTicket(db, L.addTicket(db, { project, title }).id)!
  assert.equal(L.waitsOn(db, t("fresh", "anything")), "confirm projects/fresh.md (goal, rules, verify)")
  const a = t("plain", "Parent one"),
    b = t("plain", "Parent two"),
    child = t("plain", "Child")
  L.setDeps(db, child.id, [a.id])
  assert.equal(L.waitsOn(db, child), `waits for #${a.id} (Parent one) to ship`)
  L.setDeps(db, child.id, [a.id, b.id])
  assert.equal(L.waitsOn(db, child), `waits on 2 of 2 tickets to ship (#${a.id}, #${b.id})`)
  db.prepare("UPDATE tickets SET status='shipped' WHERE id IN (?, ?)").run(a.id, b.id)
  assert.equal(L.waitsOn(db, child), "", "shipped parents hold nothing")
  const blocked = t("plain", "BLOCKED until the API is ready")
  assert.equal(L.waitsOn(db, blocked), "its title says it is blocked; queue it yourself when it is not")
  db.prepare("INSERT INTO kv VALUES (?, '1')").run(`owner-queued:${blocked.id}`)
  assert.equal(L.waitsOn(db, blocked), "", "queued by hand")
  const other = t("plain", "BLOCKED until later")
  setConfig({ ...c1, blockedTitles: false })
  assert.equal(L.waitsOn(db, other), "")
})

// ---- hooks hidden from the builder -------------------------------------------------------------------------------------------------
const settings = (hooks: object, extra: object = {}) => JSON.stringify({ model: "x", ...extra, hooks })

test("withoutHooks: drops only the hooks whose command names a listed hook, keeps the rest of the file; nothing to change = null", () => {
  const text = settings({
    PreToolUse: [{ matcher: "Bash", hooks: [{ command: "node lint-hook.js" }, { command: "node keep.js" }] }, { hooks: [{ command: "fmt-hook" }] }],
    Stop: [{ hooks: [{ command: "keep-stop.sh" }] }],
    Odd: "not a list",
  })
  assert.deepEqual(JSON.parse(L.withoutHooks(text, ["lint-hook", "fmt-hook"])!), {
    model: "x",
    hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ command: "node keep.js" }] }], Stop: [{ hooks: [{ command: "keep-stop.sh" }] }] },
  })
  assert.equal(L.withoutHooks(text, []), null, "no names")
  assert.equal(L.withoutHooks(text, ["nothing-matches"]), null)
  assert.equal(L.withoutHooks("{ not json", ["lint-hook"]), null)
  assert.equal(L.withoutHooks("null", ["lint-hook"]), null)
  assert.equal(L.withoutHooks(JSON.stringify({ model: "x" }), ["lint-hook"]), null, "no hooks section")
  assert.equal(
    L.withoutHooks(JSON.stringify({ hooks: { Stop: [{ hooks: [{ command: "lint-hook" }] }] } }), ["lint-hook"]),
    JSON.stringify({ hooks: {} }, null, 2),
    "an event with nothing left is removed",
  )
})

test("withHooksBack: puts hidden hooks back into the group with the same matcher, else a group of their own, never twice; not a JSON object = null", () => {
  const original = settings({
    PreToolUse: [
      { matcher: "Bash", hooks: [{ command: "lint-hook" }, { command: "keep.js" }] },
      { matcher: "Edit", hooks: [{ command: "fmt-hook" }] },
    ],
    Stop: [{ hooks: [{ command: "stop-hook" }] }],
    Plain: [{ hooks: [{ command: "unrelated" }] }],
  })
  const names = ["lint-hook", "fmt-hook", "stop-hook"]
  const mine = settings({ PreToolUse: [{ matcher: "Bash", hooks: [{ command: "keep.js" }] }], Notification: [{ hooks: [{ command: "mine.sh" }] }] }, { model: "builder-edit" })
  const back = JSON.parse(L.withHooksBack(original, mine, names)!)
  assert.equal(back.model, "builder-edit", "the builder's other edits stay")
  assert.deepEqual(back.hooks.PreToolUse, [
    { matcher: "Bash", hooks: [{ command: "keep.js" }, { command: "lint-hook" }] },
    { matcher: "Edit", hooks: [{ command: "fmt-hook" }] },
  ])
  assert.deepEqual(back.hooks.Stop, [{ hooks: [{ command: "stop-hook" }] }], "an event the builder removed comes back whole")
  assert.deepEqual(back.hooks.Notification, [{ hooks: [{ command: "mine.sh" }] }])
  assert.equal("Plain" in back.hooks, false, "a hook nobody hid is not put back")
  const again = L.withHooksBack(original, JSON.stringify(back), names)!
  assert.equal(JSON.parse(again).hooks.PreToolUse[0].hooks.length, 2, "already there: not added twice")
  assert.deepEqual(JSON.parse(L.withHooksBack(original, JSON.stringify({ model: "x" }), names)!).hooks.Stop, [{ hooks: [{ command: "stop-hook" }] }], "the builder has no hooks section")
  assert.equal(L.withHooksBack(original, "{ nope", names), null)
  assert.equal(L.withHooksBack(original, "[1]", names), null)
  assert.equal(L.withHooksBack(original, "null", names), null)
  assert.deepEqual(JSON.parse(L.withHooksBack("{ nope", mine, names) ?? "null"), null, "an unreadable original changes nothing")
})

// ---- dobby confirm -----------------------------------------------------------------------------------------------------------------
test("confirmProject: an unknown name, an already confirmed project, then the real confirm that drops only the confirmed line", () => {
  assert.equal(L.confirmProject("ghost"), "No project called ghost.")
  assert.equal(L.confirmProject("plain"), "plain is already confirmed.")
  draft("newapp", "confirmed: false\nverify: true\ninstall: none needed", "## Goal\nCount things.\n\n## Agents may do on their own\nEdit src.\n\n## Always ask me\nAnything with money.\n")
  const out = L.confirmProject("newapp")
  assert.equal(
    out,
    [
      "Confirmed newapp; its tickets can be built now.",
      "Goal: Count things.",
      "Verify: (none: set verify in the project file; builds stay stopped until you do)",
      "Install: (nothing)",
      "Agents may do on their own: Edit src.",
      "Always ask: Anything with money.",
    ].join("\n"),
  )
  assert.equal(readFileSync(`${dir}/drafts/newapp.md`, "utf8").startsWith("---\nverify: true\ninstall: none needed\n---\n## Goal"), true)
  assert.equal(L.loadProjects().newapp.confirmed, undefined)
  draft("bare", "confirmed: false\nverify: npm test\ninstall: npm ci", "No sections here.\n")
  assert.equal(
    L.confirmProject("bare"),
    [
      "Confirmed bare; its tickets can be built now.",
      "Goal: (none written)",
      "Verify: npm test",
      "Install: npm ci",
      "Agents may do on their own: (nothing written)",
      "Always ask: (nothing written)",
    ].join("\n"),
  )
})
