// Ship's PR-exists and not-mergeable paths: fake gh results, real local git. Never touches GitHub.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/foreman-ship-`)
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/secrets.env`
process.env.DOBBY_PROJECTS = `${dir}/projects`
process.env.DOBBY_BUILDER_SANDBOX = "off" // the install step must not start a nested sandbox
process.env.JEV_API_KEY = ""
mkdirSync(`${dir}/projects`, { recursive: true })
const { run } = await import("../src/graphs/review.ts")
const { createPr, mergeOrRebase, rebaseAndPush } = await import("../src/graphs/ticket.ts")

test("create: 'already exists' reuses the PR", async () => {
  const url = "https://github.com/ownerdev/tally/pull/742"
  const exists = `a pull request for branch "foreman/254" into branch "main" already exists:\n${url}`
  assert.deepEqual(
    await createPr(
      () => ({ ok: false, out: exists }),
      () => assert.fail("no view needed"),
    ),
    { ok: true, out: url },
  )
  assert.deepEqual(
    await createPr(
      () => ({ ok: false, out: 'a pull request for branch "x" into branch "main" already exists' }),
      () => ({ ok: true, out: url }),
    ),
    { ok: true, out: url },
  )
  assert.equal(
    (
      await createPr(
        () => ({ ok: false, out: "boom" }),
        () => assert.fail("no view"),
      )
    ).out,
    "boom",
  )
})

test("merge: 'not mergeable' rebases once and retries once; a conflicted rebase names the files and pushes nothing", async () => {
  const root = mkdtempSync(`${tmpdir()}/foreman-rebase-`)
  const g = (cwd: string, ...args: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" })
  const origin = (...args: string[]) => g(root, "--git-dir", `${root}/origin.git`, ...args)
  g(root, "init", "-q", "--bare", "-b", "main", "origin.git")
  g(root, "clone", "-q", `${root}/origin.git`, "repo")
  const repo = `${root}/repo`
  const commit = (f: string, text: string) => {
    writeFileSync(`${repo}/${f}`, text)
    g(repo, "add", ".")
    g(repo, "commit", "-qm", text)
  }
  commit("a.txt", "base\n")
  g(repo, "push", "-q", "origin", "HEAD:main")
  const branch = (name: string, f: string) => {
    g(repo, "checkout", "-qb", name, "main")
    commit(f, `${name}\n`)
    g(repo, "push", "-qu", "origin", name)
    g(repo, "checkout", "-q", "main")
  }
  branch("foreman/1", "b.txt")
  branch("foreman/2", "a.txt")
  commit("a.txt", "main moved\n")
  g(repo, "push", "-q", "origin", "main")
  const calls: string[] = []
  const rec = (cmd: string, args: string[], cwd?: string) => (calls.push(args.join(" ")), run(cmd, args, cwd))
  const outcomes = [
    { ok: false, out: "Pull request #742 is not mergeable: merge conflicts" },
    { ok: true, out: "merged" },
  ]

  // clean rebase: verify runs in the rebase worktree, branch is force-pushed on top of main, merge retried once
  const verified: string[] = []
  let i = 0
  const ok = await mergeOrRebase(
    () => outcomes[Math.min(i++, 1)],
    () => rebaseAndPush(rec, repo, `${root}/wt1`, "foreman/1", "main", (wt) => (verified.push(wt), { ok: true, out: "" })),
  )
  assert.deepEqual(ok, { ok: true, out: "merged" })
  assert.deepEqual(verified, [`${root}/wt1`])
  assert.equal(origin("merge-base", "--is-ancestor", "main", "foreman/1").status, 0)
  assert.ok(calls.some((c) => c.includes("--force-with-lease")))
  assert.equal(existsSync(`${root}/wt1`), false)

  // conflicted rebase: aborted, files named, merge not retried, nothing pushed
  const before = origin("rev-parse", "foreman/2").stdout
  let merges = 0
  const bad = await mergeOrRebase(
    () => (merges++, { ok: false, out: "not mergeable" }),
    () => rebaseAndPush(rec, repo, `${root}/wt2`, "foreman/2", "main", () => assert.fail("no verify on conflict")),
  )
  assert.equal(bad.ok, false)
  assert.deepEqual(bad.conflicts, ["a.txt"])
  assert.equal(merges, 1)
  assert.equal(origin("rev-parse", "foreman/2").stdout, before)
  assert.equal(existsSync(`${root}/wt2`), false)

  // red verify after a clean rebase pushes nothing; other merge errors are not retried
  assert.match((await rebaseAndPush(rec, repo, `${root}/wt3`, "foreman/1", "main", () => ({ ok: false, out: "red" }))).out, /verify failed after rebase/)
  assert.equal(
    (
      await mergeOrRebase(
        () => ({ ok: false, out: "auth" }),
        () => assert.fail("no rebase"),
      )
    ).out,
    "auth",
  )

  // after a rebase the retried merge waits for checks on the new head; red checks skip the merge
  const order: string[] = []
  await mergeOrRebase(
    () => (order.push("merge"), { ok: false, out: "not mergeable" }),
    () => (order.push("rebase"), { ok: true, out: "" }),
    () => (order.push("checks"), { ok: true, out: "" }),
  )
  assert.deepEqual(order, ["merge", "rebase", "checks", "merge"])
  const red = await mergeOrRebase(
    () => ({ ok: false, out: "not mergeable" }),
    () => ({ ok: true, out: "" }),
    () => ({ ok: false, out: "checks failed" }),
  )
  assert.equal(red.out, "checks failed")
})

const { waitChecks, landPr } = await import("../src/merge.ts")
const stubGh =
  (answers: Record<string, () => { ok: boolean; out: string }>, calls: string[] = []) =>
  (cmd: string, args: string[], cwd?: string) => {
    calls.push(`${cmd} ${args.join(" ")}${cwd ? ` @${cwd}` : ""}`)
    const k = Object.keys(answers).find((a) => args.join(" ").includes(a))
    return k ? answers[k]() : { ok: true, out: "" }
  }
const rows = (...r: [string, string, string?][]) => JSON.stringify(r.map(([name, bucket, workflow]) => ({ name, bucket, workflow: workflow ?? "" })))

test("checks: every check counts except Dobby's own review workflow; required-only is opt-in; failing name first", async () => {
  const none = () => {}
  // 13 Tally tickets: the leftover Actions "review" job failed "Not logged in" and blocked the merge
  const all: string[] = []
  assert.deepEqual(await waitChecks(stubGh({ checks: () => ({ ok: false, out: rows(["test", "pass", "CI"], ["review", "fail", "Claude Review"]) }) }, all), "ownerdev/tally", 7, none), {
    ok: true,
    out: "required checks passed (1)",
  })
  assert.equal(all[0].includes("--required"), true) // default: required checks only
  // default: a failing non-required check does not block (gh --required never lists it)
  assert.equal(
    (
      await waitChecks(
        stubGh({ "--required": () => ({ ok: false, out: rows(["test", "pass", "CI"]) }), checks: () => ({ ok: false, out: rows(["preview", "fail", "Vercel"], ["test", "pass", "CI"]) }) }),
        "r/r",
        1,
        none,
      )
    ).ok,
    true,
  )
  // mergeChecks: "all" counts every check, and the failing one is named
  const { config, setConfig } = await import("../src/config.ts")
  const before = config()
  setConfig({ ...before, mergeChecks: "all" })
  try {
    assert.equal(
      (await waitChecks(stubGh({ checks: () => ({ ok: false, out: rows(["preview", "fail", "Vercel"], ["test", "pass", "CI"]) }) }), "r/r", 1, none)).out,
      "check failed: preview (Vercel). PR left open.",
    )
  } finally {
    setConfig(before)
  }
  // a repo with no required checks falls back to all checks
  assert.deepEqual(await waitChecks(stubGh({ "--required": () => ({ ok: false, out: rows(["test", "pass", "CI"]) }) }), "ownerdev/tally", 7, none), { ok: true, out: "required checks passed (1)" })
  const calls: string[] = []
  const fallback = await waitChecks(
    stubGh(
      {
        "--required": () => ({ ok: false, out: "no required checks reported on the 'foreman/5' branch" }),
        "checks 7": () => ({ ok: false, out: rows(["build", "pass", "CI"], ["lint", "fail", "CI"], ["Claude Review", "fail"]) }),
      },
      calls,
    ),
    "ownerdev/tally",
    7,
    none,
  )
  assert.equal(fallback.out, "check failed: lint (CI). PR left open.")
  assert.deepEqual(
    calls.map((c) => c.includes("--required")),
    [true, false],
  )
  assert.equal((await waitChecks(stubGh({ checks: () => ({ ok: false, out: "no checks reported on the 'x' branch" }) }), "r/r", 1, none)).ok, true) // no CI at all merges as before
  // pending, then green: polls with the injected sleep; still pending at the cap: names what is still running
  let n = 0
  const slept: number[] = []
  assert.equal((await waitChecks(stubGh({ checks: () => ({ ok: false, out: rows(["test", n++ ? "pass" : "pending", "CI"]) }) }), "r/r", 1, (ms) => slept.push(ms))).ok, true)
  assert.deepEqual(slept, [20_000, 30_000])
  assert.match((await waitChecks(stubGh({ checks: () => ({ ok: false, out: rows(["e2e", "pending", "CI"]) }) }), "r/r", 1, none, 2)).out, /^checks still running after 40 min: e2e \(CI\)/)
  assert.match((await waitChecks(stubGh({ checks: () => ({ ok: false, out: "HTTP 502" }) }), "r/r", 1, none)).out, /^could not read the checks/)
})

test("waitChecks: a GitHub network error on the checks read is waited out with backoff (30 min cap), a real failing check still fails", async () => {
  // TLS timeout twice, then green: retried with 30 s, 60 s waits, passes
  let n = 0
  const slept: number[] = []
  const ok = await waitChecks(
    stubGh({ checks: () => ({ ok: false, out: n++ < 2 ? 'Post "https://api.github.com/graphql": net/http: TLS handshake timeout' : rows(["test", "pass", "CI"]) }) }),
    "r/r",
    1,
    (ms) => slept.push(ms),
  )
  assert.equal(ok.ok, true)
  assert.deepEqual(slept, [20_000, 30_000, 60_000])
  // never reachable: waits at most 30 min in all, then transient (never a verdict)
  const waits: number[] = []
  const down = await waitChecks(stubGh({ checks: () => ({ ok: false, out: "read tcp: connection reset by peer" }) }), "r/r", 1, (ms) => waits.push(ms))
  assert.deepEqual([down.ok, down.transient], [false, true])
  const total = waits.slice(1).reduce((a, b) => a + b, 0)
  assert.ok(total >= 30 * 60_000 && total <= 35 * 60_000, `waited ${total} ms`)
  // rate limit counts too
  let k = 0
  assert.equal((await waitChecks(stubGh({ checks: () => ({ ok: false, out: k++ ? rows(["test", "pass", "CI"]) : "gh: API rate limit exceeded (HTTP 403)" }) }), "r/r", 1, () => {})).ok, true)
  // a real failing check is not retried and not transient
  let reads = 0
  const red = await waitChecks(stubGh({ checks: () => (reads++, { ok: false, out: rows(["test", "fail", "CI"]) }) }), "r/r", 1, () => {})
  assert.deepEqual([red.ok, red.transient, reads], [false, undefined, 1])
})

test("landPr: a queued merge (gh exits 0, PR still OPEN) is waited for until MERGED; never merging says so", async () => {
  let views = 0
  const slept: number[] = []
  const q = stubGh({ "pr checks": () => ({ ok: true, out: "[]" }), "pr merge": () => ({ ok: true, out: "queued" }), "pr view": () => ({ ok: true, out: ++views < 4 ? "OPEN" : "MERGED" }) }, [])
  const ok = await landPr(q, { repo: "ownerdev/tally", pr: 7, sha: "rev1", merge: ["pr", "merge", "7"], rebase: () => assert.fail("no rebase"), sleep: (ms) => void slept.push(ms) })
  assert.equal(ok.ok, true)
  assert.ok(slept.filter((x) => x === 30_000).length >= 3)
  const never = await landPr(stubGh({ "pr checks": () => ({ ok: true, out: "[]" }), "pr merge": () => ({ ok: true, out: "" }), "pr view": () => ({ ok: true, out: "OPEN" }) }, []), {
    repo: "ownerdev/tally",
    pr: 7,
    sha: "rev1",
    merge: ["pr", "merge", "7"],
    rebase: () => assert.fail("no rebase"),
    sleep: () => {},
  })
  assert.match(never.out, /OPEN 30 minutes after gh pr merge \(a merge queue or auto-merge/)
})

test("landPr (ship's merge): checks first, merge by branch in the repo, MERGED confirmed; red checks never merge", async () => {
  const calls: string[] = []
  const r = stubGh({ "pr checks": () => ({ ok: true, out: "[]" }), "pr merge": () => ({ ok: true, out: "" }), "pr view": () => ({ ok: true, out: "MERGED\n" }) }, calls)
  const ok = await landPr(r, {
    repo: "ownerdev/tally",
    pr: 7,
    sha: "rev1",
    cwd: "/repo",
    merge: ["pr", "merge", "foreman/5", "--squash", "--delete-branch"],
    rebase: () => assert.fail("no rebase"),
    sleep: () => {},
  })
  assert.equal(ok.ok, true)
  assert.deepEqual(
    calls.map((c) => c.split(" ").slice(0, 3).join(" ")),
    ["gh pr checks", "gh pr merge", "gh pr view"],
  )
  assert.match(calls[1], /foreman\/5 --squash --delete-branch --match-head-commit rev1 @\/repo$/)
  // main moved: the rebase starts from the reviewed head and the retried merge matches the pushed head
  const merges: string[] = []
  let first = true
  const moved = await landPr(
    stubGh(
      {
        "pr checks": () => ({ ok: true, out: "[]" }),
        "pr merge": () => (first ? ((first = false), { ok: false, out: "not mergeable: merge conflicts" }) : { ok: true, out: "" }),
        "pr view": () => ({ ok: true, out: "MERGED" }),
      },
      merges,
    ),
    { repo: "ownerdev/tally", pr: 7, sha: "rev1", merge: ["pr", "merge", "7"], rebase: (sha) => ({ ok: sha === "rev1", out: "", sha: "rev2" }), sleep: () => {} },
  )
  assert.equal(moved.ok, true)
  assert.deepEqual(
    merges.filter((c) => c.includes("merge")).map((c) => c.split(" ").pop()),
    ["rev1", "rev2"],
  )
  const red: string[] = []
  const no = await landPr(stubGh({ "pr checks": () => ({ ok: false, out: rows(["test", "fail", "CI"]) }) }, red), {
    repo: "ownerdev/tally",
    pr: 7,
    sha: "rev1",
    merge: ["pr", "merge", "7"],
    rebase: () => assert.fail("no rebase"),
    sleep: () => {},
  })
  assert.deepEqual([no.ok, no.out, red.some((c) => c.includes("merge"))], [false, "check failed: test (CI). PR left open.", false])
})

const { setupWorktree, reviewPushed } = await import("../src/graphs/ticket.ts")
const { open } = await import("../src/db.ts")

test("prepare: a conflict ticket gets git merge origin/<base> started in its worktree, markers left for the Builder; failures fail plainly", async () => {
  const root = mkdtempSync(`${tmpdir()}/foreman-prep-`)
  const g = (cwd: string, ...args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8" })
  g(root, "init", "-q", "--bare", "-b", "main", "origin.git")
  g(root, "clone", "-q", `${root}/origin.git`, "repo")
  const repo = `${root}/repo`
  g(repo, "config", "user.name", "t")
  g(repo, "config", "user.email", "t@t")
  const commit = (f: string, text: string) => {
    writeFileSync(`${repo}/${f}`, text)
    g(repo, "add", ".")
    g(repo, "commit", "-qm", text)
  }
  commit("a.txt", "base\n")
  g(repo, "push", "-q", "origin", "HEAD:main")
  for (const [b, f] of [
    ["foreman/1", "a.txt"],
    ["foreman/2", "b.txt"],
  ]) {
    g(repo, "checkout", "-qb", b, "main")
    commit(f, `${b}\n`)
    g(repo, "push", "-qu", "origin", b)
    g(repo, "checkout", "-q", "main")
  }
  commit("a.txt", "main moved\n")
  g(repo, "push", "-q", "origin", "main")
  const calls: string[][] = []
  const rec = (cmd: string, args: string[], cwd?: string) => (calls.push([cmd, ...args]), run(cmd, args, cwd))
  const x = { repo, base: "main", install: "true" }

  assert.equal(await setupWorktree(rec, { ...x, wt: `${root}/wt1`, branch: "foreman/1", conflict: true }), "")
  assert.match(readFileSync(`${root}/wt1/a.txt`, "utf8"), /^<<<<<<< /m)
  assert.equal(g(`${root}/wt1`, "rev-parse", "-q", "--verify", "MERGE_HEAD").status, 0) // in progress: the Builder resolves, git add, git commit
  assert.ok(calls.some((c) => c.join(" ") === "git merge --no-edit origin/main"))
  assert.ok(calls.every((c) => c[0] === "git")) // argument arrays, no shell

  assert.equal(await setupWorktree(rec, { ...x, wt: `${root}/wt2`, branch: "foreman/2", conflict: true }), "") // no conflict: merged and committed
  assert.equal(g(`${root}/wt2`, "merge-base", "--is-ancestor", "origin/main", "HEAD").status, 0)
  // a Resolve-merge-conflicts ticket: Dobby fetches origin/<base> itself, and no merge is started (the Builder does that)
  calls.length = 0
  assert.equal(await setupWorktree(rec, { ...x, wt: `${root}/wt5`, branch: "foreman/20", onto: "foreman/2", fetchBase: true }), "")
  assert.ok(calls.some((c) => c.join(" ") === "git fetch -q origin main"))
  assert.ok(!calls.some((c) => c[1] === "merge"))
  assert.match(await setupWorktree(rec, { ...x, base: "nope", wt: `${root}/wt6`, branch: "foreman/21", onto: "foreman/2", fetchBase: true }), /^git fetch origin nope failed/)
  assert.equal(await setupWorktree(rec, { ...x, wt: `${root}/wt3`, branch: "foreman/9" }), "") // a new ticket: fresh branch from origin/main
  assert.equal(readFileSync(`${root}/wt3/a.txt`, "utf8"), "main moved\n")

  // failures: plain reasons instead of a "Claude did not start" loop
  assert.match(await setupWorktree(rec, { ...x, base: "nope", wt: `${root}/wt4`, branch: "foreman/10" }), /^could not create the worktree on foreman\/10/)
  assert.match(await setupWorktree(rec, { ...x, install: "false", wt: `${root}/wt5`, branch: "foreman/11" }), /^install failed \(false\)/)
  assert.match(await setupWorktree(rec, { ...x, wt: `${root}/wt6`, branch: "foreman/12", onto: "no-such-branch" }), /^can't check out no-such-branch/)
  assert.match(await setupWorktree(() => ({ ok: true, out: "" }), { ...x, wt: `${root}/never`, branch: "foreman/13" }), /worktree .*never is missing/)
})

test("fix push onto a PR branch: the pushed head is reviewed inline; a GitHub head that lags 60 s pings once and skips the review", async () => {
  const db = open(":memory:")
  const view = (head: string) => (cmd: string, _args: string[]) =>
    cmd === "git" ? { ok: true, out: "abc1234fff\n" } : { ok: true, out: JSON.stringify({ number: 7, headRefOid: head, url: "https://github.com/ownerdev/tally/pull/7" }) }
  const reviewed: string[] = [],
    pings: string[] = []
  const review = async (repo: string, n: number) => (reviewed.push(`${repo}#${n}`), { state: "success", why: "pass (haiku, rule)" })
  let polls = 0
  const lagThenOk = (cmd: string, args: string[]) => (cmd === "gh" && polls++ < 2 ? view("old0000")(cmd, args) : view("abc1234fff")(cmd, args))
  const ok = await reviewPushed(db, { run: lagThenOk, repo: "/r", branch: "foreman/9", onto: "foreman/5", ticket: 9, review, ping: (t) => pings.push(t), sleep: async () => {} })
  assert.equal(ok, "review of abc1234: success, pass (haiku, rule)")
  assert.deepEqual([reviewed, pings], [["ownerdev/tally#7"], []])
  const lag = await reviewPushed(db, { run: view("old0000"), repo: "/r", branch: "foreman/9", onto: "foreman/5", ticket: 9, review, ping: (t) => pings.push(t), sleep: async () => {} })
  assert.match(lag, /^review not run: GitHub still shows old0000 .* after 60 s, not the pushed abc1234/)
  assert.equal(reviewed.length, 1)
  assert.equal(pings.length, 1)
})

test("deployProject (stubbed sh): lock, the migrate card bound to its head, nothing-to-deploy apart from Deployed", async () => {
  const { deployProject } = await import("../src/deploy.ts")
  const db = open(":memory:")
  const dep = mkdtempSync(`${tmpdir()}/foreman-deploy-`)
  mkdirSync(`${dep}/mig`)
  writeFileSync(`${dep}/mig/0058_backfill.sql`, "UPDATE txns SET kind = 'upi' WHERE kind IS NULL;\n")
  const projects = {
    tally: { name: "tally", repo: dep, deploy_dir: dep, deploy: "bun run deploy", migrations: "mig", base: "main", install: "true", verify: "true", priority: 5, jev: false, paused: false, rules: "" },
  } as any
  const S1 = "1111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    S2 = "2222222bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
  const env = { head: S1, prod: "", migs: "mig/0058_backfill.sql\n", deployOut: "Deployed api.", ran: [] as string[], all: [] as string[], cards: [] as { text: string; data?: string }[] }
  const sh = (cmd: string) => {
    env.all.push(cmd)
    if (cmd === "git rev-parse HEAD") return { ok: true, out: `${env.head}\n` }
    if (cmd.includes("deploy/prod^{commit}")) return { ok: !!env.prod, out: env.prod }
    if (cmd.startsWith("git diff --name-only")) return { ok: true, out: env.migs }
    if (cmd.includes("bun run deploy")) return (env.ran.push(cmd), { ok: true, out: env.deployOut })
    return { ok: true, out: "" } // status clean, pull ok
  }
  const notify = (async (text: string, _f: unknown, buttons?: { data: string }[]) => (env.cards.push({ text, data: buttons?.[0]?.data }), true)) as any
  const go = (o: { migrate?: boolean; at?: string } = {}) => deployProject(db, "tally", { tapped: true, ...o, sh: sh as any, notify, projects })

  // a live lock (this process) queues one more run instead of deploying twice
  db.prepare("INSERT INTO kv VALUES ('deploy:lock:tally', ?)").run(`${Date.now()}:${process.pid}`)
  assert.equal(await go(), "tally: a deploy is running; another one follows it")
  assert.ok(db.prepare("SELECT 1 FROM kv WHERE k='deploy:again:tally'").get())
  db.prepare("DELETE FROM kv").run()

  // a data migration waits; the card's button names the head it showed
  assert.match(await go(), /^tally: waiting for the owner \(data migration mig\/0058_backfill.sql\)$/)
  assert.equal(env.cards.at(-1)!.data, `deploynow tally migrate ${S1}`)
  assert.deepEqual(env.ran, [])
  // main moved before the tap (or an old card without a head): refused, fresh card for the new head
  env.head = S2
  assert.match(await go({ migrate: true, at: S1 }), /the tap was for 1111111, not 2222222: new card sent$/)
  assert.equal(env.cards.at(-1)!.data, `deploynow tally migrate ${S2}`)
  assert.match(await go({ migrate: true }), /new card sent$/)
  assert.deepEqual(env.ran, [])
  // the tap for this head runs the deploy with --migrate
  assert.equal(await go({ migrate: true, at: S2 }), "tally: deployed 2222222")
  assert.deepEqual(env.ran, ["true && bun run deploy --migrate"])
  // ignored build output is cleared before install, and only on a run that deploys
  const { DEPLOY_CLEAN } = await import("../src/deploy.ts")
  assert.equal(env.all.filter((c) => c === DEPLOY_CLEAN).length, 1)
  assert.ok(env.all.indexOf(DEPLOY_CLEAN) < env.all.indexOf("true && bun run deploy --migrate"))
  assert.match(env.cards.at(-1)!.text, /^🚀 Deployed · tally\nMigrations run: 0058_backfill.sql/) // no commit number as a name

  // nothing new: said as such, no "Deployed" card, and the deploy step is not even run when prod is at HEAD
  const cards = env.cards.length
  env.migs = ""
  env.deployOut = "Nothing to deploy since 1111111."
  assert.equal(await go(), "tally: nothing to deploy at 2222222 (the deploy step found no app changes)")
  env.prod = S2
  assert.equal(await go(), "tally: nothing to deploy (2222222 is already live)")
  assert.equal(env.ran.length, 2)
  assert.equal(env.cards.length, cards)
  assert.equal(db.prepare("SELECT 1 FROM kv WHERE k='deploy:lock:tally'").get(), undefined)
})

test("deployOnFailure: notify = card only; ticket = one top-priority fix ticket; fix = built at once, then quiet while it is open", async () => {
  const { deployProject } = await import("../src/deploy.ts")
  const { config, setConfig } = await import("../src/config.ts")
  setConfig({ ...config(), paths: { ...config().paths, projects: `${dir}/projects` } }) // the queue gate reads the project files: only this test's folder
  const db = open(":memory:")
  const dep = mkdtempSync(`${tmpdir()}/foreman-deployfail-`)
  const projects = {
    tally: { name: "tally", repo: dep, deploy_dir: dep, deploy: "bun run deploy", base: "main", install: "true", verify: "true", priority: 5, jev: false, paused: false, rules: "" },
  } as any
  const sh = (cmd: string) =>
    cmd === "git rev-parse HEAD"
      ? { ok: true, out: "3333333cccccccccccccccccccccccccccccccc\n" }
      : cmd.includes("deploy/prod^{commit}")
        ? { ok: false, out: "" }
        : cmd.includes("bun run deploy")
          ? good
            ? { ok: true, out: "Deployed api." }
            : { ok: false, out: "Mobile doctor FAILED\nerror: 1 check failed" }
          : { ok: true, out: "" }
  let good = false
  const cards: string[] = [],
    started: number[] = [],
    keys: (string | undefined)[] = []
  const notify = (async (text: string, _f: unknown, _b: unknown, to?: { key?: string }) => (cards.push(text), keys.push(to?.key), true)) as any
  let gate = { ok: true, why: "" } // the pacing gate the fix build must pass
  const go = (onFailure: "notify" | "ticket" | "fix") => deployProject(db, "tally", { tapped: true, sh: sh as any, notify, projects, onFailure, startFix: (id) => started.push(id), gate: () => gate })
  const tickets = () => db.prepare("SELECT id, title, priority, status FROM tickets").all() as { id: number; title: string; priority: number; status: string }[]

  assert.match(await go("notify"), /^tally: deploy failed: /)
  assert.equal(tickets().length, 0)
  assert.doesNotMatch(cards.at(-1)!, /#\d/)

  assert.match(await go("ticket"), /Fix ticket #1 is first in the queue/)
  // Part D (#2215): the title says plainly what it is and goes through queueTicket's safety checks like any ticket (the default preset lets a deploy fix through)
  assert.deepEqual(
    tickets().map(({ title, priority, status }) => ({ title, priority, status })),
    [{ title: "Fix the failing deploy of main", priority: 100, status: "ready" }],
  )
  assert.deepEqual(started, [])
  // a second failure while #1 is open: no second ticket
  assert.match(await go("ticket"), /Fix #1 is already queued/)
  assert.equal(tickets().length, 1)

  // fix mode: #1 still open, so nothing new and no message
  const n = cards.length
  assert.match(await go("fix"), /fix #1 is on it/)
  assert.equal(cards.length, n)
  // #1 failed: a fresh fix ticket, started now, one message
  db.prepare("UPDATE tickets SET status='failed' WHERE id=1").run()
  assert.match(await go("fix"), /An engineer is fixing it now \(#2\)/)
  assert.deepEqual(started, [2])
  assert.equal(cards.length, n + 1)
  assert.match(
    cards.at(-1)!,
    /^🔴 Deploy failed · tally\n(The deploy has failed \d+ times in a row\. )?Nothing new went live.*\nAn engineer is fixing it now \(#2\); its merge deploys again\.\ndetails\n> /s,
  )
  assert.ok(keys.every((k) => k === "deploy:tally")) // one card per project, edited by later failures

  // a good deploy settles the card quietly (no buttons), resets the count, and the next failure is a new card
  db.prepare("INSERT INTO kv VALUES ('discord:wh:needs-you', 'id/token'), ('discord:msg:deploy:tally', 'm1'), ('discord:msg:deploy:tally:head', 'x')").run()
  const calls: { url: string; method?: string; body: any }[] = []
  const fetcher = (async (url: string, init?: RequestInit) => (
    calls.push({ url: String(url), method: init?.method, body: JSON.parse(String(init?.body)) }),
    new Response("{}")
  )) as unknown as typeof fetch
  good = true
  assert.equal(await deployProject(db, "tally", { tapped: true, sh: sh as any, notify, projects, fetcher }), "tally: deployed 3333333")
  assert.equal(calls[0].method, "PATCH")
  assert.match(calls[0].body.content, /^✅ Deploy fixed · tally/)
  assert.deepEqual(calls[0].body.components, [])
  assert.equal((db.prepare("SELECT COUNT(*) n FROM kv WHERE k LIKE 'deploy:fails:%' OR k LIKE 'discord:msg:deploy:%'").get() as { n: number }).n, 0)

  // the pacing gate says no: the fix ticket is queued first, but no build starts until usage allows
  good = false
  gate = { ok: false, why: "weekly at 50% (your cap is 50%)" }
  db.prepare("UPDATE tickets SET status='failed' WHERE id=2").run()
  assert.match(await go("fix"), /Fix ticket #3 is first in the queue; it starts when your usage allows \(weekly at 50%/)
  assert.deepEqual(started, [2], "no fix build started past the gate")
  assert.equal((db.prepare("SELECT status FROM tickets WHERE id=3").get() as { status: string }).status, "ready")

  // safety rules that keep deploys for the owner apply to the auto-fix ticket too: it waits in the backlog, nothing is started
  setConfig({ ...config(), safety: { ...config().safety, rules: { ...config().safety.rules, deploys: "owner" } } })
  db.prepare("UPDATE tickets SET status='shipped'").run()
  db.prepare("DELETE FROM kv WHERE k LIKE 'deploy:fix:%'").run()
  good = false
  started.length = 0
  assert.match(await go("fix"), /is in the backlog and waits for your OK/)
  const held = tickets().at(-1)!
  assert.deepEqual([held.title, held.status], ["Fix the failing deploy of main", "backlog"])
  assert.deepEqual(started, [])
})

test("DEPLOY_CLEAN (real git): removes ignored build output, keeps node_modules, .env* and tracked files", async () => {
  const { DEPLOY_CLEAN } = await import("../src/deploy.ts")
  const d = mkdtempSync(`${tmpdir()}/foreman-clean-`)
  const git = (...a: string[]) => spawnSync("git", a, { cwd: d })
  git("init", "-q")
  writeFileSync(`${d}/.gitignore`, "node_modules\n.env*\n.expo\ndist\n")
  writeFileSync(`${d}/tracked.ts`, "")
  git("add", "-A")
  for (const f of ["node_modules/a/dist", "apps/mobile/.expo"]) mkdirSync(`${d}/${f}`, { recursive: true })
  for (const f of ["node_modules/a/i.js", "node_modules/a/dist/i.cjs", ".env.local", "apps/mobile/.expo/types.d.ts"]) writeFileSync(`${d}/${f}`, "")
  const r = spawnSync("sh", ["-c", DEPLOY_CLEAN], { cwd: d })
  assert.equal(r.status, 0)
  assert.ok(!existsSync(`${d}/apps/mobile/.expo`))
  for (const f of ["node_modules/a/i.js", "node_modules/a/dist/i.cjs", ".env.local", "tracked.ts"]) assert.ok(existsSync(`${d}/${f}`), f)
})

test("verify refuses an unfinished merge or committed conflict markers (test files may hold them); install is retried once", async () => {
  const { conflictLeft, markerFiles } = await import("../src/graphs/ticket.ts")
  const add = (file: string, ...lines: string[]) => `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1 +1,${lines.length} @@\n${lines.map((l) => `+${l}`).join("\n")}\n`
  assert.deepEqual(markerFiles(add("src/a.ts", "<<<<<<< HEAD", "x", "=======", "y", ">>>>>>> origin/main") + add("tests/merge.test.ts", "<<<<<<< ours") + add("README.md", "Title", "=======")), [
    "src/a.ts",
  ])
  const root = mkdtempSync(`${tmpdir()}/foreman-verify-`)
  const g = (cwd: string, ...args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8" })
  g(root, "init", "-q", "--bare", "-b", "main", "origin.git")
  g(root, "clone", "-q", `${root}/origin.git`, "repo")
  const repo = `${root}/repo`
  g(repo, "config", "user.name", "t")
  g(repo, "config", "user.email", "t@t")
  writeFileSync(`${repo}/a.txt`, "base\n")
  g(repo, "add", ".")
  g(repo, "commit", "-qm", "base")
  g(repo, "push", "-q", "origin", "HEAD:main")
  g(repo, "checkout", "-qb", "foreman/1")
  writeFileSync(`${repo}/a.txt`, "mine\n")
  g(repo, "commit", "-qam", "mine")
  g(repo, "checkout", "-q", "main")
  writeFileSync(`${repo}/a.txt`, "theirs\n")
  g(repo, "commit", "-qam", "theirs")
  g(repo, "push", "-q", "origin", "main")
  const wt = `${root}/wt`
  let installs = 0
  assert.equal(await setupWorktree(run, { repo, wt, branch: "foreman/1", base: "main", install: "x", conflict: true }, () => ({ ok: installs++ > 0, out: "" })), "")
  assert.equal(installs, 2) // the first install failed, the retry passed
  assert.match(conflictLeft(run, wt, "main"), /^The merge with origin\/main is not finished: resolve the conflicts in a\.txt/)
  g(wt, "add", "-A")
  g(wt, "commit", "-qm", "merge, markers and all")
  assert.match(conflictLeft(run, wt, "main"), /^Conflict markers .* still in a\.txt/)
  writeFileSync(`${wt}/a.txt`, "resolved\n")
  g(wt, "commit", "-qam", "resolve")
  assert.equal(conflictLeft(run, wt, "main"), "")
  // the rebase refuses a branch that moved since the review
  g(repo, "push", "-q", "origin", "foreman/1")
  const moved = await rebaseAndPush(run, repo, `${root}/rb`, "foreman/1", "main", () => assert.fail("no verify"), "0000000000000000000000000000000000000000")
  assert.match(moved.out, /foreman\/1 moved since the review/)
})

test("deployFrom worktree: a fresh worktree of origin/main with the .env files, removed after a good and after a failed deploy", async () => {
  const { deployProject } = await import("../src/deploy.ts")
  const db = open(":memory:")
  const root = mkdtempSync(`${tmpdir()}/foreman-deploywt-`)
  const g = (cwd: string, ...a: string[]) => spawnSync("git", a, { cwd, encoding: "utf8" })
  g(root, "init", "-q", "--bare", "-b", "main", "origin.git")
  g(root, "clone", "-q", "origin.git", "repo")
  const repo = `${root}/repo`
  writeFileSync(`${repo}/.gitignore`, ".env*\n")
  writeFileSync(`${repo}/app.txt`, "v1\n")
  g(repo, "-c", "user.email=t@t", "-c", "user.name=t", "add", ".")
  g(repo, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "v1")
  g(repo, "push", "-q", "origin", "HEAD:main")
  writeFileSync(`${repo}/app.txt`, "local edit, not committed\n") // a dirty clone is no reason to refuse: the worktree is fresh
  writeFileSync(`${repo}/.env.production`, "X=1\n")
  const out = `${root}/deployed`
  const project = (deploy: string) => ({ tally: { name: "tally", repo, deploy, base: "main", install: "true", verify: "true", priority: 5, jev: false, paused: false, rules: "" } }) as any
  const notify = (async () => true) as any
  const worktrees = () =>
    g(repo, "worktree", "list", "--porcelain")
      .stdout.split("\n")
      .filter((l) => l.startsWith("worktree ")).length

  const good = `test -f .env.production && cp app.txt '${out}'`
  assert.equal(
    await deployProject(db, "tally", { tapped: true, from: "worktree", notify, projects: project(good) }),
    `tally: deployed ${g(repo, "rev-parse", "--short=7", "origin/main").stdout.trim()}`,
  )
  assert.equal(readFileSync(out, "utf8"), "v1\n") // origin/main's file, not the dirty clone's
  assert.equal(worktrees(), 1)

  assert.match(await deployProject(db, "tally", { tapped: true, from: "worktree", notify, projects: project("echo 'error: build failed'; false") }), /^tally: deploy failed: /)
  assert.equal(worktrees(), 1)

  // deploy_copy: other gitignored files come along; one that is missing fails in plain words, and the worktree still goes
  mkdirSync(`${repo}/apps/mobile`, { recursive: true })
  writeFileSync(`${repo}/apps/mobile/google-services.json`, "{}\n")
  const copied = (deploy_copy: string[]) => ({ tally: { ...project(`test -f apps/mobile/google-services.json && cp app.txt '${out}'`).tally, deploy_copy } })
  db.prepare("DELETE FROM kv").run()
  assert.match(await deployProject(db, "tally", { tapped: true, from: "worktree", notify, projects: copied(["apps/mobile/google-services.json"]) }), /^tally: deployed /)
  assert.match(
    await deployProject(db, "tally", { tapped: true, from: "worktree", notify, projects: copied(["apps/mobile/missing.json"]) }),
    /apps\/mobile\/missing.json is listed in deploy_copy but is not in /,
  )
  assert.equal(worktrees(), 1)
  assert.deepEqual(existsSync(`${dir}/deploy-wt`) ? readdirSync(`${dir}/deploy-wt`) : [], [])
})

test("waitChecks after a rebase: no checks yet is pending when the old head had some; none ever appearing fails; a repo without CI still passes", async () => {
  const none = () => {}
  let n = 0
  const late = stubGh({ checks: () => ({ ok: false, out: n++ < 3 ? "no checks reported on the 'x' branch" : rows(["test", "pass", "CI"]) }) })
  assert.equal((await waitChecks(late, "r/r", 1, none, 80, false, true)).ok, true)
  assert.ok(n > 3)
  const never = await waitChecks(stubGh({ checks: () => ({ ok: false, out: "no checks reported on the 'x' branch" }) }), "r/r", 1, none, 80, false, true)
  assert.equal(never.ok, false)
  assert.match(never.out, /no checks appeared on the new head/)
  // landPr: the first wait saw checks, the rebased head shows none: no second merge
  const merges: string[] = []
  let first = true,
    calls = 0
  const r = stubGh({
    "pr checks": () => ({ ok: true, out: calls++ === 0 ? rows(["test", "pass", "CI"]) : "no checks reported" }),
    "pr merge": () => (merges.push("m"), first ? ((first = false), { ok: false, out: "not mergeable: merge conflicts" }) : { ok: true, out: "" }),
    "pr view": () => ({ ok: true, out: "OPEN" }),
  })
  const out = await landPr(r, { repo: "ownerdev/tally", pr: 7, sha: "rev1", merge: ["pr", "merge", "7"], rebase: () => ({ ok: true, out: "", sha: "rev2" }), sleep: () => {} })
  assert.equal(out.ok, false)
  assert.equal(merges.length, 1)
})

test("landPr: a pause is asked right before each gh pr merge, and a held merge is flagged; slow queue and unreadable state are transient", async () => {
  const calls: string[] = []
  const r = stubGh({ "pr checks": () => ({ ok: true, out: "[]" }), "pr merge": () => ({ ok: true, out: "" }), "pr view": () => ({ ok: true, out: "MERGED" }) }, calls)
  const held = await landPr(r, { repo: "ownerdev/tally", pr: 7, sha: "rev1", merge: ["pr", "merge", "7"], rebase: () => assert.fail("no rebase"), sleep: () => {}, held: () => "merges paused by you" })
  assert.equal(held.ok, false)
  assert.equal(held.held, "merges paused by you")
  assert.equal(calls.filter((c) => c.includes("pr merge")).length, 0)
  const q = await landPr(stubGh({ "pr checks": () => ({ ok: true, out: "[]" }), "pr merge": () => ({ ok: true, out: "" }), "pr view": () => ({ ok: true, out: "OPEN" }) }), {
    repo: "ownerdev/tally",
    pr: 7,
    sha: "rev1",
    merge: ["pr", "merge", "7"],
    rebase: () => assert.fail("no rebase"),
    sleep: () => {},
  })
  assert.deepEqual([q.ok, q.transient, q.queued], [false, true, true])
  const u = await landPr(stubGh({ "pr checks": () => ({ ok: true, out: "[]" }), "pr merge": () => ({ ok: true, out: "" }), "pr view": () => ({ ok: false, out: "" }) }), {
    repo: "ownerdev/tally",
    pr: 7,
    sha: "rev1",
    merge: ["pr", "merge", "7"],
    rebase: () => assert.fail("no rebase"),
    sleep: () => {},
  })
  assert.deepEqual([u.ok, u.transient], [false, true])
  const red = await landPr(stubGh({ "pr checks": () => ({ ok: false, out: rows(["test", "fail", "CI"]) }) }), {
    repo: "ownerdev/tally",
    pr: 7,
    sha: "rev1",
    merge: ["pr", "merge", "7"],
    rebase: () => assert.fail("no rebase"),
    sleep: () => {},
  })
  assert.equal(red.transient, undefined) // a red check is a verdict
})

test("deployProject: no deploy/prod tag fails closed (every migration is pending; the recorded last deploy narrows it); a failed listing stops the deploy; each pass renews the lock", async () => {
  const { deployProject } = await import("../src/deploy.ts")
  const db = open(":memory:")
  const dep = mkdtempSync(`${tmpdir()}/foreman-deploy-`)
  mkdirSync(`${dep}/mig`)
  writeFileSync(`${dep}/mig/0001_drop.sql`, "DROP TABLE legacy;\n")
  const projects = {
    tally: { name: "tally", repo: dep, deploy_dir: dep, deploy: "bun run deploy", migrations: "mig", base: "main", install: "true", verify: "true", priority: 5, jev: false, paused: false, rules: "" },
  } as any
  const SHA = "1111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  const env = { diffOk: true, diffs: [] as string[], ran: [] as string[], cards: 0 }
  const sh = (cmd: string) => {
    if (cmd === "git rev-parse HEAD") return { ok: true, out: `${SHA}\n` }
    if (cmd.includes("deploy/prod^{commit}")) return { ok: false, out: "" } // no tag
    if (cmd.startsWith("git rev-parse -q --verify")) return { ok: true, out: `${SHA}\n` }
    if (cmd.startsWith("git diff --name-only")) return (env.diffs.push(cmd), env.diffOk ? { ok: true, out: "mig/0001_drop.sql\n" } : { ok: false, out: "fatal: bad revision" })
    if (cmd.includes("bun run deploy")) return (env.ran.push(cmd), { ok: true, out: "Deployed." })
    return { ok: true, out: "" }
  }
  const notify = (async () => (env.cards++, true)) as any
  const go = (o: { migrate?: boolean; at?: string } = {}) => deployProject(db, "tally", { tapped: true, ...o, sh: sh as any, notify, projects })
  assert.match(await go(), /^tally: waiting for the owner \(data migration mig\/0001_drop.sql\)/)
  assert.match(env.diffs[0], /hash-object -t tree/) // no tag, no recorded deploy: everything is pending
  assert.deepEqual([env.ran.length, env.cards], [0, 1])
  assert.equal(await go({ migrate: true, at: SHA }), "tally: deployed 1111111")
  assert.match(env.ran[0], /--migrate$/)
  // Dobby records the head it deployed and diffs from there when the tag is missing
  await go()
  assert.ok(env.diffs.at(-1)!.includes(`git diff --name-only ${SHA} HEAD`))
  // a listing that fails is not "no migrations"
  env.diffOk = false
  assert.match(await go(), /deploy failed: could not list the pending migrations/)
  // the lock is renewed on each pass of the again-loop
  env.diffOk = true
  db.prepare("DELETE FROM kv").run()
  db.prepare("INSERT INTO kv VALUES ('deploy:lock:tally', ?)").run(`${Date.now() - 40 * 60_000}:${process.pid}`)
  db.prepare("DELETE FROM kv WHERE k='deploy:lock:tally'").run()
  let seen = 0
  const slow = (cmd: string) => {
    if (cmd.includes("bun run deploy")) seen = Number((db.prepare("SELECT v FROM kv WHERE k='deploy:lock:tally'").get() as { v: string }).v.split(":")[0])
    return sh(cmd)
  }
  await deployProject(db, "tally", { tapped: true, migrate: true, at: SHA, sh: slow as any, notify, projects })
  assert.ok(Date.now() - seen < 60_000)
})

test("landPr: gh saying the PR is already queued waits for MERGED; a transient check failure after a rebase stays transient", async () => {
  let views = 0
  const q = await landPr(
    stubGh({
      "pr checks": () => ({ ok: true, out: "[]" }),
      "pr merge": () => ({ ok: false, out: "Pull request is already in the merge queue" }),
      "pr view": () => ({ ok: true, out: ++views < 3 ? "OPEN" : "MERGED" }),
    }),
    { repo: "ownerdev/tally", pr: 7, sha: "rev1", merge: ["pr", "merge", "7"], rebase: () => assert.fail("no rebase"), sleep: () => {} },
  )
  assert.equal(q.ok, true)
  let calls = 0
  const t = await landPr(
    stubGh({
      "pr checks": () => ({ ok: true, out: calls++ === 0 ? "[]" : "HTTP 502" }),
      "pr merge": () => ({ ok: false, out: "not mergeable: merge conflicts" }),
      "pr view": () => ({ ok: true, out: "OPEN" }),
    }),
    { repo: "ownerdev/tally", pr: 7, sha: "rev1", merge: ["pr", "merge", "7"], rebase: () => ({ ok: true, out: "", sha: "rev2" }), sleep: () => {} },
  )
  assert.deepEqual([t.ok, t.transient], [false, true])
})

test("deployProject: a deploy step that finds nothing to deploy still records the head as live; a check named network-tests is not transient", async () => {
  const { deployProject } = await import("../src/deploy.ts")
  const db = open(":memory:")
  const dep = mkdtempSync(`${tmpdir()}/foreman-deploy-`)
  const projects = {
    tally: { name: "tally", repo: dep, deploy_dir: dep, deploy: "bun run deploy", base: "main", install: "true", verify: "true", priority: 5, jev: false, paused: false, rules: "" },
  } as any
  const SHA = "3333333cccccccccccccccccccccccccccccccc"
  const sh = (cmd: string) =>
    cmd === "git rev-parse HEAD"
      ? { ok: true, out: `${SHA}\n` }
      : cmd.includes("deploy/prod^{commit}")
        ? { ok: false, out: "" }
        : cmd.includes("bun run deploy")
          ? { ok: true, out: "Nothing to deploy since x." }
          : { ok: true, out: "" }
  assert.match(await deployProject(db, "tally", { tapped: true, sh: sh as any, notify: (async () => true) as any, projects }), /nothing to deploy at 3333333/)
  assert.equal((db.prepare("SELECT v FROM kv WHERE k='deploy:last:tally'").get() as { v: string }).v, SHA)
  const red = await landPr(
    stubGh({ "pr checks": () => ({ ok: true, out: "[]" }), "pr merge": () => ({ ok: false, out: "check network-tests is required" }), "pr view": () => ({ ok: true, out: "OPEN" }) }),
    { repo: "ownerdev/tally", pr: 7, sha: "rev1", merge: ["pr", "merge", "7"], rebase: () => assert.fail("no rebase"), sleep: () => {} },
  )
  assert.equal(red.transient, undefined)
})

test("landPr: a base-modified error, a 5xx and 'not mergeable' while mergeable is UNKNOWN are retried with backoff (merge.retries); a real conflict is not", async () => {
  const merge = ["pr", "merge", "7"]
  const go = (fails: string[], mergeable = "CONFLICTING") => {
    const slept: number[] = [],
      merges: string[] = []
    let i = 0
    const r = stubGh({
      "pr checks": () => ({ ok: true, out: "[]" }),
      "pr merge": () => (merges.push("merge"), i < fails.length ? { ok: false, out: fails[i++] } : { ok: true, out: "" }),
      mergeable: () => ({ ok: true, out: mergeable }),
      "pr view": () => ({ ok: true, out: merges.length > fails.length ? "MERGED" : "OPEN" }),
    })
    return landPr(r, { repo: "ownerdev/tally", pr: 7, sha: "rev1", merge, rebase: () => ({ ok: false, out: "rebase conflicts", conflicts: ["a.ts"] }), sleep: (ms) => void slept.push(ms) }).then(
      (out) => ({ out, slept: slept.slice(1), merges: merges.length }),
    )
  }
  const base = await go(["GraphQL: Base branch was modified. Review and try the merge again. (mergePullRequest)"])
  assert.deepEqual([base.out.ok, base.merges, base.slept], [true, 2, [5000]])
  const five = await go(["HTTP 502: Bad Gateway", "HTTP 503"])
  assert.deepEqual([five.out.ok, five.merges, five.slept], [true, 3, [5000, 10_000]])
  const unknown = await go(["Pull request #7 is not mergeable"], "UNKNOWN")
  assert.deepEqual([unknown.out.ok, unknown.merges], [true, 2])
  const conflict = await go(["Pull request #7 is not mergeable"], "CONFLICTING") // not retried: it goes to the rebase path, which reports the conflict
  assert.deepEqual([conflict.merges, conflict.out.conflicts], [1, ["a.ts"]])
  const { config, setConfig } = await import("../src/config.ts")
  const before = config()
  setConfig({ ...before, merge: { retries: 1 } })
  try {
    const capped = await go(["HTTP 502", "HTTP 502", "HTTP 502"])
    assert.deepEqual([capped.out.ok, capped.out.transient, capped.merges], [false, true, 2]) // 1 try + 1 retry, then the ticket's transient path
  } finally {
    setConfig(before)
  }
})

test("landPr: two PRs adding to the same export list merge one after the other without owner action; the second is rebased on the first's merge", async () => {
  const root = mkdtempSync(`${tmpdir()}/foreman-queue-`)
  const g = (cwd: string, ...args: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" })
  const origin = (...args: string[]) => g(root, "--git-dir", `${root}/origin.git`, ...args).stdout.trim()
  g(root, "init", "-q", "--bare", "-b", "main", "origin.git")
  g(root, "clone", "-q", `${root}/origin.git`, "repo")
  const repo = `${root}/repo`
  const write = (text: string) => {
    writeFileSync(`${repo}/index.ts`, text)
    g(repo, "add", ".")
    g(repo, "commit", "-qm", "x")
  }
  write("export { a } from './a'\n")
  g(repo, "push", "-q", "origin", "HEAD:main")
  for (const n of ["b", "c"]) {
    g(repo, "checkout", "-qb", `foreman/${n}`, "main")
    write(`export { a } from './a'\nexport { ${n} } from './${n}'\n`)
    g(repo, "push", "-qu", "origin", `foreman/${n}`)
    g(repo, "checkout", "-q", "main")
  }
  // fake GitHub over the bare repo: a PR merges (main moves to its head) only when its head contains main
  const gh = (cmd: string, args: string[]) => {
    const line = args.join(" "),
      head = args[args.indexOf("--match-head-commit") + 1]
    if (line.includes("pr checks")) return { ok: true, out: "[]" }
    if (line.includes("pr merge")) {
      if (g(root, "--git-dir", `${root}/origin.git`, "merge-base", "--is-ancestor", "main", head).status !== 0) return { ok: false, out: "Pull request is not mergeable: merge conflicts" }
      origin("update-ref", "refs/heads/main", head)
      return { ok: true, out: "" }
    }
    if (line.includes("compare")) return { ok: true, out: origin("rev-list", "--count", `${line.split("...")[1].split(" ")[0]}..main`) }
    if (line.includes("pr view")) return { ok: true, out: "MERGED" }
    return { ok: true, out: "" }
  }
  const r = (cmd: string, args: string[], cwd?: string) => (cmd === "gh" ? gh(cmd, args) : run(cmd, args, cwd))
  const rebased: string[] = []
  const land = (n: string, pr: number) =>
    landPr(r, {
      repo: "ownerdev/tally",
      pr,
      sha: origin("rev-parse", `foreman/${n}`),
      base: "main",
      merge: ["pr", "merge", String(pr)],
      sleep: () => {},
      rebase: (sha) => rebaseAndPush(r, repo, `${root}/wt-${n}`, `foreman/${n}`, "main", () => (rebased.push(n), { ok: true, out: "" }), sha, {}).then((x) => ({ ...x, sha: x.sha })),
      reviewHead: (sha) => (reviewed.push(sha), { ok: true, out: "pass" }),
    }) // #2310: a conflict merged with main changes the head, so it is reviewed before it lands
  const reviewed: string[] = []
  const [one, two] = await Promise.all([land("b", 1), land("c", 2)])
  assert.deepEqual([one.ok, two.ok, one.conflicts, two.conflicts], [true, true, undefined, undefined])
  assert.equal(reviewed.length, 1) // the merged head of the second PR, not the first
  assert.deepEqual(rebased, ["c"]) // only the second one was behind, and it was rebased (its conflict on the export list kept both lines)
  g(repo, "fetch", "-q", "origin")
  assert.equal(g(repo, "show", "origin/main:index.ts").stdout, "export { a } from './a'\nexport { b } from './b'\nexport { c } from './c'\n")
})
