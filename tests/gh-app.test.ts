// review.app (Dobby reviews as its own GitHub App) and review.requireCheck (Dobby's ruleset). Offline: fetch and gh are faked.
import assert from "node:assert/strict"
import { createVerify, generateKeyPairSync } from "node:crypto"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-app-`)
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/s.txt`
writeFileSync(process.env.DOBBY_SECRETS, "")
const G = await import("../src/gh-app.ts")
const R = await import("../src/require-check.ts")
const { open } = await import("../src/db.ts")
const { config, setConfig } = await import("../src/config.ts")
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString()

test("appJwt: RS256 over header.body, iss = app id, 60 s back-dated, under 10 minutes", () => {
  const now = Date.UTC(2026, 10, 12, 10)
  const [h, b, s] = G.appJwt("12345", pem, now).split(".")
  assert.deepEqual(JSON.parse(Buffer.from(h, "base64url").toString()), { alg: "RS256", typ: "JWT" })
  const body = JSON.parse(Buffer.from(b, "base64url").toString())
  assert.equal(body.iss, "12345")
  assert.equal(body.iat, now / 1000 - 60)
  assert.ok(body.exp - body.iat <= 600)
  assert.equal(createVerify("RSA-SHA256").update(`${h}.${b}`).verify(publicKey, Buffer.from(s, "base64url")), true)
})

test("installationToken: finds the installation from the repo, mints a token, caches it until near expiry", async () => {
  G.clearTokenCache()
  const calls: string[] = []
  const now = Date.UTC(2026, 10, 12, 10)
  const fetcher = (async (url: string, init: RequestInit) => {
    calls.push(`${init.method} ${new URL(url).pathname}`)
    assert.match(String((init.headers as Record<string, string>).authorization), /^Bearer ey/)
    if (url.endsWith("/repos/acme/widget/installation")) return new Response(JSON.stringify({ id: 77 }))
    if (url.endsWith("/app/installations/77/access_tokens")) return new Response(JSON.stringify({ token: `ghs_${calls.length}`, expires_at: new Date(now + 3600_000).toISOString() }), { status: 201 })
    return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 })
  }) as unknown as typeof fetch
  const app = { appId: "1", privateKeyPath: "/nowhere.pem" }
  const t1 = await G.installationToken("acme/widget", { app, fetcher, now, pem })
  const t2 = await G.installationToken("acme/widget", { app, fetcher, now: now + 30 * 60_000, pem })
  assert.equal(t1, t2, "cached")
  assert.deepEqual(
    calls.filter((c) => c.startsWith("POST")),
    ["POST /app/installations/77/access_tokens"],
  )
  const t3 = await G.installationToken("acme/widget", { app, fetcher, now: now + 58 * 60_000, pem })
  assert.notEqual(t3, t1, "re-minted within 5 minutes of expiry")
  await assert.rejects(G.installationToken("acme/other", { app, fetcher, now, pem }), /404/)
})

test("reviewEvent and the check: fail requests changes, pass approves, skip or error only comments", () => {
  assert.equal(G.reviewEvent("fail", false), "REQUEST_CHANGES")
  assert.equal(G.reviewEvent("pass", false), "APPROVE")
  assert.equal(G.reviewEvent("pass", true), "COMMENT")
  assert.equal(G.reviewEvent("error", false), "COMMENT")
  assert.equal(G.checkConclusion("fail", false), "failure")
  assert.equal(G.checkConclusion("pass", true), "neutral")
  assert.equal(G.checkConclusion("fail", false, true), "success", "accepted by the owner")
  assert.deepEqual(G.appGaps({ pull_requests: "write", checks: "read", contents: "read", issues: "write", metadata: "read" }, ["pull_request", "issue_comment"]), [
    "permission checks: needs read and write, has read",
    "event pull_request_review_comment is not subscribed",
  ])
  assert.equal(G.gateName(null), "Claude Review")
  assert.equal(G.gateName({ appId: "1", privateKeyPath: "x" }), "Dobby Review")
})

test("markGate: with the app a Dobby Review check-run and no status; keepStatus posts both; no app = the status as before", async () => {
  const rv = await import("../src/graphs/review.ts")
  const seen: string[] = []
  const d = { ...rv.real, run: (_c: string, args: string[]) => (seen.push(args.join(" ")), { ok: true, out: "" }) }
  rv.markGate(d, "acme/widget", "abc1234", { verdict: "fail", skipped: false, description: "fail: 2 new" })
  assert.equal(seen.length, 1)
  assert.match(seen[0], /statuses\/abc1234 .*context=Claude Review/)
  seen.length = 0
  setConfig({ ...config(), review: { ...config().review, app: { appId: "1", privateKeyPath: "x" } } })
  rv.markGate({ ...d, app: { botLogin: "dobby-review[bot]" } }, "acme/widget", "abc1234", { verdict: "pass", skipped: false, description: "pass" })
  assert.equal(seen.length, 1)
  assert.match(seen[0], /-X POST repos\/acme\/widget\/check-runs --input/)
  seen.length = 0
  setConfig({ ...config(), review: { ...config().review, app: { appId: "1", privateKeyPath: "x", keepStatus: true } } })
  rv.markGate({ ...d, app: { botLogin: "dobby-review[bot]" } }, "acme/widget", "abc1234", { verdict: "pass", skipped: false, description: "pass" })
  assert.equal(seen.length, 2, "check-run and the old status")
  setConfig(undefined)
})

test("withApp: no app = the same deps; a failed token = today's behaviour; else deps carry the app's login", async () => {
  const rv = await import("../src/graphs/review.ts")
  const db = open(":memory:")
  const d = { ...rv.real, run: () => ({ ok: true, out: "" }) }
  assert.equal(await rv.withApp(db, d, "acme/widget"), d)
  setConfig({ ...config(), review: { ...config().review, app: { appId: "1", privateKeyPath: "x" } } })
  const failed = await rv.withApp(db, d, "acme/widget", async () => {
    throw new Error("not installed")
  })
  assert.equal(failed.app, undefined)
  const ok = await rv.withApp(
    db,
    d,
    "acme/widget",
    async () => "ghs_x",
    async () => ({ slug: "dobby-review", botLogin: "dobby-review[bot]", name: "Dobby", permissions: {}, events: [] }),
  )
  assert.equal(ok.app?.botLogin, "dobby-review[bot]")
  assert.equal(ok.asOwner, d, "merges keep the owner's gh (the app has no write on contents)")
  assert.equal(rv.settingsFor("acme/widget").botLogin, "dobby-review[bot]", "commands answer the app's login")
  setConfig(undefined)
})

type Call = { args: string[]; body?: object }
const fakeGh = (repo: object, opts: { plan?: string; rulesets?: object[]; rules?: object } = {}) => {
  const calls: Call[] = []
  const gh: import("../src/require-check.ts").Gh = (args, body) => {
    calls.push({ args, body })
    const path = args.find((a) => /^(repos|orgs|user)/.test(a)) ?? ""
    if (args[0] === "-X") return { ok: true, out: "{}" }
    if (path.endsWith("/rulesets")) return { ok: true, out: JSON.stringify(opts.rulesets ?? []) }
    if (/\/rulesets\/\d+$/.test(path)) return { ok: true, out: JSON.stringify(opts.rules ?? {}) }
    if (path === "user" || path.startsWith("orgs/")) return { ok: true, out: JSON.stringify({ plan: { name: opts.plan ?? "free" } }) }
    return { ok: true, out: JSON.stringify(repo) }
  }
  return { gh, calls, writes: () => calls.filter((c) => c.args[0] === "-X") }
}

test("requireCheck: public repo gets Dobby's ruleset; private on Free is skipped with the note; Pro allows it with where-possible", () => {
  const pub = fakeGh({ private: false, owner: { login: "acme", type: "User" } })
  assert.match(R.syncRuleset(pub.gh, "acme/widget", "public", "Dobby Review"), /now blocks merges until "Dobby Review"/)
  const w = pub.writes()[0]
  assert.deepEqual(w.args, ["-X", "POST", "repos/acme/widget/rulesets"])
  assert.deepEqual((w.body as { rules: { parameters: { required_status_checks: { context: string }[] } }[] }).rules[0].parameters.required_status_checks, [{ context: "Dobby Review" }])
  const free = fakeGh({ private: true, owner: { login: "acme", type: "User" } }, { plan: "free" })
  assert.equal(R.syncRuleset(free.gh, "acme/secret", "where-possible", "Claude Review"), `acme/secret: ${R.FREE_NOTE}`)
  assert.equal(free.writes().length, 0)
  const pro = fakeGh({ private: true, owner: { login: "acme", type: "Organization" } }, { plan: "team" })
  assert.match(R.syncRuleset(pro.gh, "acme/secret", "where-possible", "Claude Review"), /private repo on GitHub team/)
  const onlyPublic = fakeGh({ private: true, owner: { login: "acme", type: "User" } }, { plan: "pro" })
  assert.equal(R.syncRuleset(onlyPublic.gh, "acme/secret", "public", "Claude Review"), "")
  assert.equal(onlyPublic.writes().length, 0)
})

test("requireCheck: ruleset:made follows the ruleset itself, however it was synced (review app, or a daily sync that finds it matching)", () => {
  const db = open(":memory:"),
    made = () => db.prepare("SELECT 1 FROM kv WHERE k='ruleset:made:acme/widget'").get() !== undefined
  const repo = { private: false, owner: { login: "acme", type: "User" } }
  R.syncRuleset(fakeGh(repo).gh, "acme/widget", "public", "Dobby Review", db) // created by `dobby review app`
  assert.ok(made())
  db.prepare("DELETE FROM kv WHERE k='ruleset:made:acme/widget'").run()
  const same = fakeGh(repo, { rulesets: [{ id: 9, name: R.RULESET }], rules: { rules: [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "Dobby Review" }] } }] } })
  assert.equal(R.syncDaily(db, same.gh, "acme/widget", "public", "Dobby Review"), "") // already matches: no line, still recorded
  assert.ok(made())
  R.syncRuleset(fakeGh(repo, { rulesets: [{ id: 9, name: R.RULESET }] }).gh, "acme/widget", "off", "Dobby Review", db)
  assert.ok(!made())
})

test("requireCheck: an existing matching ruleset is untouched; others' rulesets are never touched; off removes only Dobby's", () => {
  const same = fakeGh(
    { private: false, owner: { login: "acme", type: "User" } },
    {
      rulesets: [
        { id: 5, name: "Protect main" },
        { id: 9, name: R.RULESET },
      ],
      rules: { rules: [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "Dobby Review" }] } }] },
    },
  )
  assert.equal(R.syncRuleset(same.gh, "acme/widget", "public", "Dobby Review"), "")
  assert.equal(same.writes().length, 0)
  const theirs = fakeGh({ private: false, owner: { login: "acme", type: "User" } }, { rulesets: [{ id: 5, name: "Protect main" }] })
  R.syncRuleset(theirs.gh, "acme/widget", "public", "Dobby Review")
  assert.ok(
    theirs.writes().every((c) => !c.args.some((a) => a.endsWith("/rulesets/5"))),
    "the owner's ruleset is left alone",
  )
  const off = fakeGh(
    { private: false, owner: { login: "acme", type: "User" } },
    {
      rulesets: [
        { id: 5, name: "Protect main" },
        { id: 9, name: R.RULESET },
      ],
    },
  )
  assert.match(R.syncRuleset(off.gh, "acme/widget", "off", "Dobby Review"), /removed Dobby's/)
  assert.deepEqual(
    off.writes().map((c) => c.args),
    [["-X", "DELETE", "repos/acme/widget/rulesets/9"]],
  )
  const denied: import("../src/require-check.ts").Gh = () => ({ ok: false, out: "HTTP 403: Resource not accessible" })
  assert.match(R.syncRuleset(denied, "acme/widget", "public", "Dobby Review"), /403/)
  const freePlan: import("../src/require-check.ts").Gh = () => ({ ok: false, out: "gh: Upgrade to GitHub Pro or make this repository public to enable this feature. (HTTP 403)" })
  assert.equal(R.syncRuleset(freePlan, "acme/secret", "where-possible", "Dobby Review"), `acme/secret: ${R.FREE_NOTE}`)
  assert.equal(R.syncRuleset(freePlan, "acme/secret", "off", "Dobby Review"), "")
})
