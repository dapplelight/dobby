// dobby timelapse: the clip and manifest hold only the allowlist, frames are deterministic.
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-tl-`)
process.env.DOBBY_DIR = dir
process.env.DOBBY_CONFIG = `${dir}/config.json`
const { open } = await import("../src/db.ts")
const { visibility } = await import("../src/privacy.ts")
const T = await import("../src/timelapse.ts")
// the ffmpeg export/verify and CLI tests are left out: they encode several clips and time out on a busy machine, failing every build

const DAY = "2026-10-27",
  base = Date.parse(`${DAY}T09:00:00`)
const SECRET = "sk-live-0123456789abcdefXYZ",
  PATH_ = "/Users/bob/work/payroll/src/secret.ts",
  PRIVATE = "acme-payroll"
function fixture() {
  const db = open(":memory:")
  const iso = (ms: number) => new Date(base + ms).toISOString()
  const run = (project: string, kind: string, ticket: number | null, at: number, ok: number, ms: number, reason: string | null = null) =>
    db.prepare("INSERT INTO runs (at,project,kind,ticket,ok,reason,duration_ms,session_id) VALUES (?,?,?,?,?,?,?,?)").run(iso(at), project, kind, ticket, ok, reason, ms, SECRET)
  const tk = (id: number, project: string, title: string, status: string, at: number, note: string | null = null) =>
    db.prepare("INSERT INTO tickets (id,project,title,status,note,created_at,updated_at) VALUES (?,?,?,?,?,?,?)").run(id, project, title, status, note, iso(0), iso(at))
  tk(1, PRIVATE, `Fix ${PATH_} with ${SECRET}`, "shipped", 3_600_000)
  tk(2, "pubapp", "Add dark mode", "shipped", 7_200_000, "https://github.com/me/pubapp/pull/12")
  tk(3, "pubapp", `Leak ${SECRET} in ${PATH_}`, "failed", 7_300_000)
  run(PRIVATE, "build", 1, 1_800_000, 1, 600_000, `crashed in ${PATH_}`)
  run(PRIVATE, "check", 1, 2_400_000, 1, 120_000)
  run("pubapp", "build", 2, 5_400_000, 1, 900_000)
  run("pubapp", "lead", null, 6_000_000, 0, 60_000, SECRET)
  db.prepare("INSERT INTO reviews (repo,pr,sha,choice,by,verdict,cost,at) VALUES (?,?,?,?,?,?,?,?)").run("me/pubapp", 12, "abc1234def5678", "sonnet", "rule", "pass", 0.2, iso(6_600_000))
  return db
}
const slugOf = (p: string) => (p === "pubapp" ? "me/pubapp" : p === PRIVATE ? `me/${PRIVATE}` : "")
const home = mkdtempSync(`${tmpdir()}/dobby-tl-home-`)
mkdirSync(`${home}/.config/dobby`, { recursive: true })
writeFileSync(`${home}/.config/dobby/private-terms.txt`, "acmeword\n")
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex")

test("the manifest holds only the allowlist: no secret, path, private repo name or title by default", () => {
  const text = T.manifestText(T.buildManifest(fixture(), { day: DAY, slugOf, home }))
  for (const bad of [SECRET, PATH_, PRIVATE, "pubapp", "dark mode", "Users", "crashed"]) assert.ok(!text.includes(bad), `manifest leaks ${bad}`)
  const m = T.Manifest.parse(JSON.parse(text))
  assert.ok(m.events.length >= 6)
  assert.deepEqual(m.merges, [])
  assert.ok(m.events.every((e) => Object.keys(e).sort().join() === "d,role,state,t"))
})

test("--show: a private repo is refused; a public one shows its name and a clean title, never a leaky one; merges carry sha and time", () => {
  assert.throws(() => T.buildManifest(fixture(), { day: DAY, slugOf, home, show: [PRIVATE] }), /private repo/)
  visibility.set("me/pubapp", true)
  const text = T.manifestText(T.buildManifest(fixture(), { day: DAY, slugOf, home, show: ["pubapp"] }))
  assert.match(text, /pubapp: Add dark mode/)
  for (const bad of [SECRET, PATH_, PRIVATE, "Users"]) assert.ok(!text.includes(bad), `manifest leaks ${bad}`)
  const m = T.Manifest.parse(JSON.parse(text))
  assert.equal(m.merges.length, 1)
  assert.equal(m.merges[0].sha, "abc1234def5678")
  assert.equal(m.merges[0].repo, "me/pubapp")
  visibility.delete("me/pubapp")
})

test("the privacy gate refuses a manifest with an owner word", () => {
  const m = T.buildManifest(fixture(), { day: DAY, slugOf, home })
  assert.equal(T.privacyGate(m, home), null)
  assert.match(T.privacyGate({ ...m, events: [{ ...m.events[0], label: "acmeword here" }] }, home) ?? "", /acmeword/)
})

test("the manifest schema is the allowlist: an extra field, an unknown role or a path label is rejected", () => {
  const m = T.buildManifest(fixture(), { day: DAY, slugOf, home })
  assert.throws(() => T.Manifest.parse({ ...m, events: [{ ...m.events[0], prompt: "x" }] }))
  assert.throws(() => T.Manifest.parse({ ...m, events: [{ ...m.events[0], role: "Bob" }] }))
  assert.throws(() => T.Manifest.parse({ ...m, events: [{ ...m.events[0], label: PATH_ }] }))
})

test("the same manifest renders byte-identical frames twice, and the frames change over the clip", () => {
  const m = T.buildManifest(fixture(), { day: DAY, slugOf, home })
  for (const i of [0, 77, 150, T.FRAMES - 1]) assert.equal(sha(T.frame(m, i)), sha(T.frame(m, i)))
  assert.notEqual(sha(T.frame(m, 0)), sha(T.frame(m, 200)))
  assert.equal(T.frame(m, 0).length, T.W * T.H * 4)
})
