// dobby review app create: the manifest, the local callback flow, saving the key without printing it, and reusing an existing app. Offline.
import assert from "node:assert/strict"
import { generateKeyPairSync } from "node:crypto"
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-app-create-`)
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/s.txt`
writeFileSync(process.env.DOBBY_SECRETS, "")
const C = await import("../src/gh-app-create.ts")
const G = await import("../src/gh-app.ts")
const { readSecrets } = await import("../src/notify.ts")
const pem = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString()
const conversion = (async (url: string) => {
  assert.match(String(url), /\/app-manifests\/abc\/conversions$/)
  return new Response(JSON.stringify({ id: 4242, slug: "dobby-review-ada", pem, webhook_secret: "whsec_topsecretvalue" }), { status: 201 })
}) as unknown as typeof fetch

test("manifest: private app named for the login, exactly the permissions and events Dobby needs, local redirect", () => {
  const m = C.manifest("ada", "http://127.0.0.1:5000/callback")
  assert.equal(m.name, "Dobby Review (ada)")
  assert.equal(m.public, false)
  assert.deepEqual(m.default_permissions, { pull_requests: "write", checks: "write", contents: "read", issues: "write", metadata: "read" })
  assert.deepEqual(m.default_events, ["pull_request", "issue_comment", "pull_request_review_comment"])
  assert.equal(m.redirect_url, "http://127.0.0.1:5000/callback")
  assert.equal(m.hook_attributes.active, false)
  assert.ok(C.appName("a".repeat(39)).length <= 34, "GitHub's name limit")
})

test("manifestFlow: start page carries the manifest, a wrong state is refused, the right redirect converts the code", async () => {
  let start = ""
  const p = C.manifestFlow({
    login: "ada",
    open: (u) => {
      start = u
    },
    fetcher: conversion,
    timeoutMs: 10_000,
  })
  while (!start) await new Promise((r) => setTimeout(r, 5))
  const page = await (await fetch(start)).text()
  const state = page.match(/state=([0-9a-f]{32})/)![1]
  const m = JSON.parse(page.match(/name="manifest" value="([^"]*)"/)![1].replace(/&#(\d+);/g, (_, c) => String.fromCharCode(Number(c))))
  assert.equal(m.name, "Dobby Review (ada)")
  assert.equal(m.redirect_url, `${new URL(start).origin}/callback`)
  assert.equal((await fetch(`${new URL(start).origin}/callback?code=abc&state=nope`)).status, 400)
  assert.equal((await fetch(`${new URL(start).origin}/callback?code=abc&state=${state}`)).status, 200)
  const c = await p
  assert.equal(c.slug, "dobby-review-ada")
  assert.equal(c.pem, pem)
})

test("appCreate saves id, key and webhook secret at 0600 without printing them, then reuses that app", async () => {
  const config = `${dir}/config.json`,
    logs: string[] = [],
    opened: string[] = [],
    revealed: string[] = []
  const first = await C.appCreate({
    login: "ada",
    repos: ["ada/site", "ada/lib"],
    config,
    open: (u) => opened.push(u),
    reveal: (p) => revealed.push(p),
    say: (s) => logs.push(s),
    fetcher: conversion,
    flow: async () => ({ id: 4242, slug: "dobby-review-ada", pem, webhookSecret: "whsec_topsecretvalue" }),
  })
  const shown = [...first, ...logs].join("\n")
  for (const secret of [pem, Buffer.from(pem).toString("base64"), "whsec_topsecretvalue", "BEGIN"]) assert.ok(!shown.includes(secret), "a secret was printed")
  assert.equal(statSync(`${dir}/s.txt`).mode & 0o777, 0o600)
  const s = readSecrets()
  assert.equal(s.REVIEW_APP_ID, "4242")
  assert.equal(Buffer.from(s.REVIEW_APP_KEY_B64, "base64").toString(), pem)
  assert.equal(s.REVIEW_APP_WEBHOOK_SECRET, "whsec_topsecretvalue")
  assert.deepEqual(JSON.parse(readFileSync(config, "utf8")).review.repos, { "ada/site": { auto: "on" }, "ada/lib": { auto: "on" } })
  assert.deepEqual(G.appConfig(), { appId: "4242", privateKeyPath: undefined }, "the app now comes from the secrets file")
  assert.equal(G.appPem(G.appConfig()!), pem)
  assert.match(first.join("\n"), /apps\/dobby-review-ada\/installations\/new/)
  assert.match(first.join("\n"), /https:\/\/github\.com\/settings\/apps\/dobby-review-ada .*drag it in and save/)
  assert.ok(first.join("\n").includes(C.LOGO), "the logo path is printed")
  assert.deepEqual(opened, ["https://github.com/apps/dobby-review-ada/installations/new", "https://github.com/settings/apps/dobby-review-ada"])
  assert.deepEqual(revealed, [C.LOGO], "the logo file is revealed")

  // second run: the app exists, so no flow runs, nothing is overwritten, an owner's own auto setting stays
  writeFileSync(config, JSON.stringify({ review: { repos: { "ada/site": { auto: "drafts" } } } }))
  const before = readFileSync(`${dir}/s.txt`, "utf8")
  const identity = (async () => new Response(JSON.stringify({ slug: "dobby-review-ada", name: "Dobby Review (ada)" }))) as unknown as typeof fetch
  const again = await C.appCreate({
    login: "ada",
    repos: ["ada/site", "ada/new"],
    config,
    fetcher: identity,
    flow: async () => {
      throw new Error("must not create a second app")
    },
  })
  assert.match(again[0], /already have an app.*reusing/)
  assert.equal(readFileSync(`${dir}/s.txt`, "utf8"), before)
  assert.deepEqual(JSON.parse(readFileSync(config, "utf8")).review.repos, { "ada/site": { auto: "drafts" }, "ada/new": { auto: "on" } })
})

test("the shipped logo is a square PNG of at least 200px under 1MB", () => {
  const b = readFileSync(C.LOGO)
  assert.equal(b.subarray(1, 4).toString(), "PNG")
  const w = b.readUInt32BE(16),
    h = b.readUInt32BE(20)
  assert.equal(w, h)
  assert.ok(w >= 200)
  assert.ok(b.length < 1_000_000)
})
