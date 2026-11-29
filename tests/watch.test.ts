// Watch after deploy and on-call (src/watch.ts, src/watch-config.ts): the project lines, the doctor row, the before/after compare, the revert PR,
// the two buttons, the on-call card and the dashboard rows. Offline: every outside call is a stub.
import assert from "node:assert/strict"
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-watch-`)
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/keys`
const { open } = await import("../src/db.ts")
const W = await import("../src/watch.ts")
const C = await import("../src/watch-config.ts")
const D = await import("../src/dashboard.ts")
const { metaIssues } = await import("../src/project-keys.ts")

const proj = (watch: object, extra: object = {}) =>
  ({ name: "web", repo: dir, base: "main", install: "true", verify: "true", priority: 5, jev: true, paused: false, rules: "", watch: { smoke: [], ...watch }, ...extra }) as any
const say = () => {
  const posts: { text: string; buttons?: { text: string; data: string }[]; key?: string }[] = []
  return {
    posts,
    notify: (async (text: string, _f: unknown, buttons: any, to: any) => {
      posts.push({ text, buttons, key: to?.key })
      return true
    }) as any,
  }
}
const logs = (n: number) => async () => ({ ok: true, out: Array.from({ length: n }, (_, i) => `TypeError ${i}`).join("\n") })
/** git and gh stand-ins: every call is kept; gh pr create answers with PR #7. */
const git = (fail = "") => {
  const calls: string[] = []
  return {
    calls,
    run: async (cmd: string, args: string[]) => {
      calls.push(`${cmd} ${args.join(" ")}`)
      if (fail && calls.at(-1)!.includes(fail)) return { ok: false, out: "CONFLICT in a.ts" }
      return { ok: true, out: cmd === "gh" && args[1] === "create" ? "https://github.com/acme/web/pull/7" : "" }
    },
  }
}

test("project lines: health_url, errors, smoke (paths inside the repo only), on_call, watch_look", () => {
  assert.equal(C.projectWatch({ repo: "x" }), undefined)
  const w = C.projectWatch({ health_url: "https://a.test/up", errors: "sentry:acme/web", smoke: "scripts/a.sh, ../evil.sh, /abs.sh, scripts/b.sh", on_call: "on", watch_look: "off" })!
  assert.deepEqual(w, { healthUrl: "https://a.test/up", errors: "sentry:acme/web", smoke: ["scripts/a.sh", "scripts/b.sh"], onCall: true, look: false })
  assert.ok(C.watchOn({ watch: w }))
  assert.ok(!C.watchOn({ watch: C.projectWatch({ on_call: "on" }) })) // on-call alone names nothing to watch
  assert.deepEqual(metaIssues({ health_url: "https://a.test", errors: "x", smoke: "y", on_call: "on", watch_look: "off" }), [])
  assert.match(metaIssues({ health_url: "nope" })[0], /health_url/)
})

test("doctor row: off with a fix, on lists only what is set, a note turns it red-free but not ok", () => {
  assert.deepEqual(C.watchCheck("web", {}), {
    name: "deploy watch",
    ok: false,
    detail: "off for web: no health URL, error source or smoke scripts",
    fix: "add health_url: or errors: to projects/web.md",
    required: false,
  })
  const on = C.watchCheck("web", { watch: { healthUrl: "https://a.test", smoke: ["a.sh", "b.sh"] } })
  assert.equal(on.detail, "on for web: health, 2 smoke checks")
  assert.ok(on.ok && !on.required)
  assert.match(C.watchCheck("web", { watch: { errors: "x", smoke: [] } }, "Sentry answered 401").detail, /could not run: Sentry answered 401/)
})

test("pagePath: app and pages routes, dynamic routes skipped", () => {
  assert.equal(W.pagePath(["README.md", "src/app/pricing/page.tsx"]), "/pricing")
  assert.equal(W.pagePath(["app/(shop)/cart/page.jsx"]), "/cart")
  assert.equal(W.pagePath(["pages/index.tsx"]), "/")
  assert.equal(W.pagePath(["app/[id]/page.tsx", "pages/api/x.ts", "pages/_app.tsx"]), null)
})

test("before: a health URL that is down before the deploy means no watch, only a doctor note", async () => {
  const db = open(":memory:")
  const down = (async () => {
    throw new Error("ECONNREFUSED")
  }) as any
  assert.equal(await W.watchBefore(db, "web", proj({ healthUrl: "https://a.test/up" }), { fetcher: down }), null)
  assert.match((db.prepare("SELECT v FROM kv WHERE k='watch:note:web'").get() as any).v, /health URL had no good answer/)
  const up = (async () => ({ status: 200 })) as any
  assert.ok(await W.watchBefore(db, "web", proj({ healthUrl: "https://a.test/up", errors: "tail" }), { fetcher: up, logs: logs(2) }))
  assert.equal(db.prepare("SELECT v FROM kv WHERE k='watch:note:web'").get(), undefined) // a good reading clears the note
})

test("before: Sentry refusing the token is a note, not a failure", async () => {
  const db = open(":memory:")
  const f = (async () => ({ ok: false, status: 401 })) as any
  assert.equal(await W.watchBefore(db, "web", proj({ errors: "sentry:acme/web" }), { fetcher: f, secrets: { SENTRY_AUTH_TOKEN: "t" } }), null)
  assert.match((db.prepare("SELECT v FROM kv WHERE k='watch:note:web'").get() as any).v, /Sentry answered 401/)
})

const after = (db: any, p: any, d: any, before = { errors: 2, at: 0 }) =>
  W.watchAfter(db, "web", p, { head: "abc1234", prev: "f".repeat(40), dir, before, deployedAt: 1_000_000 }, { sleep: async () => {}, now: () => 1_000_000 + 120_000, ...d })

test("after: two hard failures open a revert PR, post the card with both buttons, and store it for the dashboard", async () => {
  const db = open(":memory:"),
    s = say(),
    g = git()
  const down = (async () => ({ status: 503 })) as any
  const out = await after(db, proj({ healthUrl: "https://a.test/up", errors: "tail" }), { fetcher: down, logs: logs(40), notify: s.notify, run: g.run })
  assert.match(out, /health check and error count failed after abc1234; revert PR #7 opened/)
  assert.equal(s.posts.length, 1)
  assert.match(
    s.posts[0].text,
    /^🔴 Deploy broke production · web\nhealth check and error count failed after deploying abc1234\. Revert PR #7 is open\. “Merge revert” puts the old version back; “Keep it” leaves the new one live\.\ndetails/,
  )
  assert.match(s.posts[0].text, /errors per 10 min: 2 before, 200 after/)
  assert.deepEqual(
    s.posts[0].buttons!.map((b) => b.text),
    ["↩️ Merge revert", "Keep it"],
  )
  assert.equal(s.posts[0].key, "watch:web")
  assert.ok(g.calls.some((c) => c.startsWith(`git revert --no-commit ${"f".repeat(40)}..abc1234`)))
  assert.ok(g.calls.some((c) => c.startsWith("git worktree remove"))) // the worktree always goes
  const b = JSON.parse((db.prepare("SELECT v FROM kv WHERE k='watch:broke:web'").get() as any).v)
  assert.equal(b.pr, 7)
  const inbox = D.inbox(db, Date.now()).rows.find((r) => r.key === "r-web")!
  assert.deepEqual([inbox.kind, inbox.title, inbox.status, inbox.primary], ["deploy", "Revert web", "Production broke after abc1234", "Merge revert"])
  assert.equal(D.needsMe(db, Date.now()).find((x) => x.reason === "Production broke")!.items.length, 1)
})

test("after: one hard failure is only logged; all passing is silent and clears an old break", async () => {
  const db = open(":memory:"),
    s = say(),
    g = git()
  const one = await after(db, proj({ errors: "tail" }), { logs: logs(40), notify: s.notify, run: g.run })
  assert.match(one, /only logged/)
  assert.equal(s.posts.length, 0)
  assert.deepEqual(g.calls, [`git log -1 --format=%s abc1234`]) // only the title read: no revert
  db.prepare("INSERT INTO kv VALUES ('watch:broke:web', '{}')").run()
  assert.match(await after(db, proj({ errors: "tail" }), { logs: logs(1), notify: s.notify, run: g.run }), /watch passed/)
  assert.equal(db.prepare("SELECT v FROM kv WHERE k='watch:broke:web'").get(), undefined)
  assert.equal(s.posts.length, 0)
})

test("after: a failing smoke script counts; a script that is not in the repo is a note", async () => {
  const db = open(":memory:"),
    s = say(),
    g = git()
  writeFileSync(`${dir}/smoke.sh`, "#!/bin/sh\nexit 1\n")
  chmodSync(`${dir}/smoke.sh`, 0o755)
  const calls: string[] = []
  const smoke = async (script: string, _cwd: string, env: NodeJS.ProcessEnv) => {
    calls.push(`${script} ${env.DOBBY_READ_ONLY}`)
    return { ok: false, out: "cart page 500" }
  }
  const out = await after(db, proj({ errors: "tail", smoke: ["smoke.sh", "gone.sh"] }), { logs: logs(40), smoke, notify: s.notify, run: g.run })
  assert.deepEqual(calls, ["smoke.sh 1"]) // read-only marker set; the missing one never ran
  assert.match(out, /error count and smoke check smoke\.sh failed/)
  assert.match((db.prepare("SELECT v FROM kv WHERE k='watch:note:web'").get() as any).v, /gone\.sh is not in the repo/)
  assert.match(s.posts[0].text, /cart page 500/)
})

test("after: no revert PR possible (conflict) still tells the owner, without buttons", async () => {
  const db = open(":memory:"),
    s = say(),
    g = git("git revert")
  await after(db, proj({ errors: "tail", smoke: [] }), { logs: logs(40), fetcher: (async () => ({ status: 500 })) as any, notify: s.notify, run: g.run }, { errors: 1, at: 0 })
  assert.equal(s.posts.length, 0) // only the error count failed: one failure
  await after(db, proj({ errors: "tail", healthUrl: "https://a.test" }), { logs: logs(40), fetcher: (async () => ({ status: 500 })) as any, notify: s.notify, run: g.run })
  assert.match(s.posts[0].text, /No revert PR could be opened: git revert: CONFLICT/)
  assert.equal(s.posts[0].buttons, undefined)
  assert.ok(g.calls.some((c) => c.startsWith("git worktree remove")))
})

test("AI look: warns only, names the page, never stores a break", async () => {
  const db = open(":memory:"),
    s = say(),
    g = { run: async () => ({ ok: true, out: "src/app/pricing/page.tsx\n" }) }
  const f = (async () => ({ status: 200, text: async () => "<h1>Application error</h1>" })) as any
  const out = await W.watchLook(
    db,
    "web",
    proj({ healthUrl: "https://a.test/up", look: true }),
    { prev: "a", head: "b", dir },
    { fetcher: f, run: g.run, notify: s.notify, look: async (pg) => `shows an error screen (${pg.html.length} chars)` },
  )
  assert.match(out, /\/pricing looks off/)
  assert.match(s.posts[0].text, /^🟡 web may look wrong after the deploy\nshows an error screen .* \(page \/pricing\)\. Open it and check\. Dobby changed nothing\.$/)
  assert.equal(s.posts[0].buttons, undefined)
  assert.equal(db.prepare("SELECT v FROM kv WHERE k='watch:broke:web'").get(), undefined)
  // off by default
  assert.equal(await W.watchLook(db, "web", proj({ healthUrl: "https://a.test/up" }), { prev: "a", head: "b", dir }, { fetcher: f, run: g.run, notify: s.notify, look: async () => "x" }), "")
})

test("Merge revert lands the PR, turns the card into Reverted and deploys; Keep it only drops the buttons", async () => {
  const db = open(":memory:")
  db.prepare("INSERT INTO kv VALUES ('watch:broke:web', ?)").run(JSON.stringify({ head: "abc1234", checks: ["health check", "error count"], at: 1, pr: 7, repo: "acme/web" }))
  assert.match(await W.mergeRevert(db, "none"), /no revert PR is waiting/)
  const calls: string[] = []
  const run = async (cmd: string, args: string[]) => {
    calls.push(`${cmd} ${args.join(" ")}`)
    return { ok: true, out: args[1] === "view" && args.includes("headRefOid") ? "deadbeef\n" : args[1] === "view" ? "MERGED" : args[1] === "checks" ? "[]" : "" }
  }
  let deployed = ""
  const out = await W.mergeRevert(db, "web", { run: run as any, sleep: async () => {}, deploy: async (_d, n) => (deployed = n) })
  assert.match(out, /reverted \(PR #7\)/)
  assert.equal(deployed, "web")
  assert.ok(calls.some((c) => c.startsWith("gh pr merge 7 -R acme/web")))
  assert.equal(db.prepare("SELECT v FROM kv WHERE k='watch:broke:web'").get(), undefined)
  db.prepare("INSERT INTO kv VALUES ('watch:broke:web', ?)").run(JSON.stringify({ head: "abc1234", checks: [], at: 1, pr: 7, repo: "acme/web" }))
  assert.match(await W.keepBroken(db, "web"), /kept abc1234 live/)
  assert.equal(db.prepare("SELECT v FROM kv WHERE k='watch:broke:web'").get(), undefined)
})

test("Merge revert waits while merges are paused", async () => {
  const db = open(":memory:"),
    P = await import("../src/pause.ts")
  db.prepare("INSERT INTO kv VALUES ('watch:broke:web', ?)").run(JSON.stringify({ head: "abc1234", checks: [], at: 1, pr: 7, repo: "acme/web" }))
  P.setPause(db, { kind: "merges" }, true, "me")
  assert.match(
    await W.mergeRevert(db, "web", {
      run: (async () => {
        throw new Error("must not run")
      }) as any,
    }),
    /merges .*paused.*again after resume/,
  )
})

test("on-call: off by default; on, a spike files one fix ticket and one edited card; recovery says healthy", async () => {
  const db = open(":memory:"),
    s = say()
  const p = proj({ errors: "tail" })
  let t = 1_000_000
  const base = { notify: s.notify, now: () => t, logs: logs(1) }
  assert.deepEqual(await W.onCall(db, base, { web: p }), []) // config watch.onCall unset and no on_call: line
  const on = proj({ errors: "tail", onCall: true })
  assert.deepEqual(await W.onCall(db, base, { web: on }), []) // a quiet reading seeds "usually"
  t += 6 * 60_000
  const spike = await W.onCall(db, { ...base, logs: logs(30) }, { web: on })
  assert.match(spike[0], /30 errors in 10 min \(usually 1\); fix #1/)
  const tk = db.prepare("SELECT title, status, priority, done_when FROM tickets WHERE id=1").get() as any
  assert.deepEqual([tk.status, tk.priority], ["ready", 100])
  assert.doesNotMatch(tk.title, /deploy|production/i)
  assert.match(tk.done_when, /30 errors in 10 min[\s\S]*TypeError/)
  assert.match(s.posts[0].text, /^🔴 Production errors · web\n30 errors in 10 min \(usually 1\)\nA fix ticket \(#1\) is first in the queue, so Dobby builds it next\.\ndetails/)
  assert.equal(s.posts[0].key, "oncall:web")
  t += 2 * 60_000
  assert.deepEqual(await W.onCall(db, { ...base, logs: logs(30) }, { web: on }), []) // asked again within 5 minutes: nothing
  t += 6 * 60_000
  await W.onCall(db, { ...base, logs: logs(30) }, { web: on }) // same words: no second post, no second ticket
  assert.equal(s.posts.length, 1)
  assert.equal((db.prepare("SELECT COUNT(*) n FROM tickets").get() as any).n, 1)
  t += 6 * 60_000
  assert.match((await W.onCall(db, base, { web: on }))[0], /healthy again/)
  assert.equal(s.posts.at(-1)!.text, "✅ Production healthy · web")
  assert.equal(s.posts.at(-1)!.key, "oncall:web")
})

test("on-call: a health check failing twice in a row wakes Dobby, one miss does not", async () => {
  const db = open(":memory:"),
    s = say()
  const on = proj({ healthUrl: "https://a.test/up", onCall: true })
  let t = 1_000_000
  const d = { notify: s.notify, now: () => t, fetcher: (async () => ({ status: 502 })) as any }
  assert.deepEqual(await W.onCall(db, d, { web: on }), [])
  t += 6 * 60_000
  const r = await W.onCall(db, d, { web: on })
  assert.match(r[0], /Health check failing since \d\d:\d\d; fix #1/)
  assert.match(s.posts[0].text, /^🔴 Production errors · web\nHealth check failing since \d\d:\d\d\nA fix ticket \(#1\) is first in the queue, so Dobby builds it next\./)
})

test("deployProject: a watched project runs the before and after checks around its deploy; an unwatched one never calls them", async () => {
  const { deployProject } = await import("../src/deploy.ts")
  const db = open(":memory:"),
    s = say(),
    g = git()
  const prev = "1".repeat(40),
    head = "2".repeat(40)
  const sh = (cmd: string) =>
    cmd === "git rev-parse HEAD" ? { ok: true, out: `${head}\n` } : cmd.includes("deploy/prod^{commit}") ? { ok: true, out: prev } : { ok: true, out: cmd.includes("run deploy") ? "Deployed." : "" }
  const base = { name: "web", repo: dir, deploy_dir: dir, deploy: "run deploy", base: "main", install: "true", verify: "true", priority: 5, jev: false, paused: false, rules: "" }
  const state = { n: 0 }
  const logsNow = async () => ({ ok: true, out: Array.from({ length: state.n }, () => "boom").join("\n") })
  const o = { tapped: true, sh, notify: s.notify, from: "checkout" as const, watch: { sleep: async () => {}, logs: logsNow, fetcher: (async () => ({ status: 500 })) as any, run: g.run } }
  // unwatched: no watch lines, so no revert and no extra card beyond the deploy's own
  await deployProject(db, "web", { ...o, projects: { web: base } as any })
  assert.ok(!s.posts.some((p) => /broke production/.test(p.text)))
  // watched: the health URL answered 500 before too, so the watch cannot run: a note, no card
  const watched = { web: { ...base, watch: { healthUrl: "https://a.test/up", errors: "tail", smoke: [] } } } as any
  await deployProject(db, "web", { ...o, projects: watched })
  assert.match((db.prepare("SELECT v FROM kv WHERE k='watch:note:web'").get() as any).v, /before the deploy/)
  assert.ok(!s.posts.some((p) => /broke production/.test(p.text)))
  // healthy before, broken after (health 500 and errors up): two hard failures, a revert PR to prev
  let calls = 0
  state.n = 1
  const flip = (async () => ({ status: calls++ === 0 ? 200 : 500 })) as any
  state.n = 1
  const o2 = { ...o, watch: { ...o.watch, fetcher: flip, logs: async () => ({ ok: true, out: Array.from({ length: calls > 1 ? 50 : 1 }, () => "boom").join("\n") }) } }
  await deployProject(db, "web", { ...o2, projects: watched })
  const card = s.posts.find((p) => /broke production/.test(p.text))!
  assert.match(card.text, /health check and error count failed after deploying 2222222\. Revert PR #7 is open\./)
  assert.ok(g.calls.some((c) => c.includes(`git revert --no-commit ${prev}..2222222`)))
})

test("on-call: the first reading seeds the usual count, so a project that normally logs 10+ errors is not a spike", async () => {
  const db = open(":memory:"),
    s = say()
  const on = proj({ errors: "tail", onCall: true })
  let t = 1_000_000
  const d = { notify: s.notify, now: () => t, logs: logs(12) }
  assert.deepEqual(await W.onCall(db, d, { web: on }), []) // no base row yet: seeded, not flagged
  assert.equal(Math.round(Number((db.prepare("SELECT v FROM kv WHERE k='oncall:base:web'").get() as any).v)), 12)
  t += 6 * 60_000
  assert.deepEqual(await W.onCall(db, d, { web: on }), []) // the same rate again is still normal
  assert.equal(s.posts.length, 0)
  assert.equal((db.prepare("SELECT COUNT(*) n FROM tickets").get() as any).n, 0)
})

test("GET /api/watch: one clean and one reverted merge, newest first, valid against WatchPage; merges with no stored result are left out", async () => {
  const { createDashboard } = await import("../src/dashboard-server.ts")
  const { WatchPage } = await import("../src/api-schema.ts")
  const db = open(":memory:"),
    s = say()
  writeFileSync(`${dir}/smoke-ok.sh`, "#!/bin/sh\nexit 0\n")
  chmodSync(`${dir}/smoke-ok.sh`, 0o755)
  const p = proj({ healthUrl: "https://a.test/up", errors: "tail", smoke: ["smoke-ok.sh"] })
  const title = (t: string) => async (cmd: string, args: string[]) => ({ ok: true, out: cmd === "git" && args[0] === "log" ? `${t}\n` : cmd === "gh" ? "https://github.com/acme/web/pull/7" : "" })
  let t = 2_000_000
  const go = (head: string, status: number, n: number, ttl: string) =>
    W.watchAfter(
      db,
      "web",
      p,
      { head, prev: "f".repeat(40), dir, before: { errors: 2, at: 0 }, deployedAt: 1_000_000 },
      { sleep: async () => {}, now: () => (t += 60_000), fetcher: (async () => ({ status })) as any, logs: logs(n), notify: s.notify, run: title(ttl) as any },
    )
  await go("aaa1111", 200, 1, "Add pricing page (#11)")
  await go("bbb2222", 503, 40, "Break checkout (#12)")
  db.prepare("INSERT INTO kv VALUES ('watch:history:old', ?)").run(JSON.stringify([{ head: "x", note: "an older shape" }])) // no stored result worth serving
  const server = createDashboard(db, { token: "t".repeat(24), now: () => 9, dist: `${dir}/no-dist`, pollMs: 30, heartbeatMs: 5000 })
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok))
  try {
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/watch`
    assert.equal((await fetch(url)).status, 401)
    const page = WatchPage.parse(await (await fetch(url, { headers: { "x-foreman-token": "t".repeat(24) } })).json())
    console.log(JSON.stringify(page, null, 2))
    assert.deepEqual(Object.keys(page.projects), ["web"])
    const [bad, good] = page.projects.web
    assert.deepEqual([bad.title, bad.outcome, bad.errors, bad.health?.ok, bad.smoke], ["Break checkout (#12)", "reverted", { before: 2, after: 17 }, false, { passed: 1, total: 1 }])
    assert.deepEqual([good.title, good.outcome, good.health?.ok, good.smoke], ["Add pricing page (#11)", "clean", true, { passed: 1, total: 1 }])
    assert.equal(good.health?.ms, 60_000) // the stand-in clock moves 60 s per read
    await W.keepBroken(db, "web") // Keep it: the change stays live, so it no longer counts as reverted
    assert.equal(W.watchHistory(db, 0).projects.web[0].outcome, "warned")
    for (let i = 0; i < 25; i++) await go(`c${i}`.padEnd(7, "0"), 200, 1, `Merge ${i}`)
    assert.equal(W.watchHistory(db, 0).projects.web.length, 20) // the last 20 only
  } finally {
    server.closeAllConnections()
    server.close()
  }
})
