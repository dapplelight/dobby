// Safety path helpers and Dobby's own check names, offline: clientPath, firmClientPath, isMigrationFile, sqlFromDiff, ownerLevel, stricter, foremanOwn.
import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-safepaths-`)
process.env.DOBBY_DIR = `${dir}/data`
process.env.DOBBY_SECRETS = `${dir}/none`
const { config, setConfig } = await import("../src/config.ts")
const S = await import("../src/safety.ts")
const { foremanOwn } = await import("../src/merge.ts")

const base = config()
const withClients = <T>(clientNames: string[], fn: () => T): T => {
  setConfig({ ...base, clientNames, clientWords: ["couple", "rsvp", "invite"] } as typeof base) // the words are the owner's own: none by default
  try {
    return fn()
  } finally {
    setConfig(base)
  }
}

test("clientPath: a client folder is client work; a template or demo with the same words is not", () => {
  withClients([], () => {
    assert.equal(S.clientPath("clients/asha-ravi/invite.tsx"), true)
    assert.equal(S.clientPath("sites/client/rsvp.ts"), true)
    assert.equal(S.clientPath("src/rsvp-form.tsx"), true, "an rsvp file outside templates/demos")
    assert.equal(S.clientPath("templates/rsvp-form.tsx"), false)
    assert.equal(S.clientPath("src/demos/rsvp/page.tsx"), false)
    assert.equal(S.clientPath("demo/couple-card.tsx"), false, "demo sources are not client work even with a client word (couple); a client folder inside is still a client, below")
    assert.equal(S.clientPath("templates/clients/asha/invite.tsx"), true, "a client folder inside templates is still a client")
    assert.equal(S.clientPath("src/footer.tsx"), false)
  })
})

test("clientPath: a name in config clientNames makes a path client work, and only while it is configured", () => {
  assert.equal(
    withClients([], () => S.clientPath("sites/tally-shop/home.tsx")),
    false,
  )
  assert.equal(
    withClients(["Tally"], () => S.clientPath("sites/tally-shop/home.tsx")),
    true,
  )
  assert.equal(
    withClients(["Tally"], () => S.clientPath("demos/tally-shop/home.tsx")),
    true,
    "a configured client name inside demos is still named",
  )
  assert.equal(
    withClients(["A.B"], () => S.clientPath("sites/axb/home.tsx")),
    false,
    "names are matched literally, not as patterns",
  )
})

test("firmClientPath: only a client/ folder or a named client's file; couple and rsvp words alone are not firm", () => {
  withClients(["Tally"], () => {
    assert.equal(S.firmClientPath("clients/asha/invite.tsx"), true)
    assert.equal(S.firmClientPath("src/couple-card.tsx"), false)
    assert.equal(S.firmClientPath("src/rsvp-form.tsx"), false)
    assert.equal(S.firmClientPath("sites/tally-shop/home.tsx"), true)
    assert.equal(S.firmClientPath("templates/rsvp/home.tsx"), false)
    assert.equal(S.firmClientPath("templates/clients/asha/home.tsx"), true)
  })
})

test("isMigrationFile: .sql and migration folders count; markdown about migrations and other code do not", () => {
  const yes = ["db/001_init.sql", "DB/X.SQL", "migrations/0002_add_col.ts", "apps/api/drizzle/0058_cap.js", "db/migration/v1.py"]
  const no = ["docs/migrations/plan.md", "docs/drizzle/readme.mdx", "src/migrations-helper.ts", "src/app.ts", "migrations/readme.txt", "drizzlex/a.ts"]
  for (const p of yes) assert.equal(S.isMigrationFile(p), true, p)
  for (const p of no) assert.equal(S.isMigrationFile(p), false, p)
})

test("sqlFromDiff: the added lines of each migration file, under the new path; other files are skipped", () => {
  const diff = [
    "diff --git a/db/001.sql b/db/002.sql",
    "--- a/db/001.sql",
    "+++ b/db/002.sql",
    "@@ -1 +1,2 @@",
    "-old",
    "+DELETE FROM users;",
    "+SELECT 1;",
    "diff --git a/src/a.ts b/src/a.ts",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -1 +1 @@",
    "+const x = 1",
    "",
  ].join("\n")
  assert.deepEqual(S.sqlFromDiff(diff), [{ path: "db/002.sql", sql: "DELETE FROM users;\nSELECT 1;" }])
})

test("ownerLevel is true for owner and never only; stricter picks the higher rank", () => {
  assert.deepEqual((["auto", "review", "owner", "never"] as const).map(S.ownerLevel), [false, false, true, true])
  assert.equal(S.stricter("review", "auto"), "review")
  assert.equal(S.stricter("review", "owner"), "owner")
  assert.equal(S.stricter("never", "owner"), "never")
})

test("foremanOwn: Dobby's own review checks are ignored when waiting for CI; a normal check is kept", () => {
  const c = (name: string, workflow = "") => ({ name, bucket: "pass", workflow })
  assert.equal(foremanOwn(c("review", "Claude Review")), true, "by workflow")
  assert.equal(foremanOwn(c("Claude Review")), true)
  assert.equal(foremanOwn(c("Dobby Review")), true, "the app's check")
  assert.equal(foremanOwn(c("test", "CI")), false)
  assert.equal(foremanOwn(c("Dobby Review Docs")), false, "an exact name, not a prefix")
  assert.equal(foremanOwn(c("claude review")), false, "case matters")
})
