// notify.digest with the jev tool on (own file: config is read once per process).
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-notify-jev-`)
writeFileSync(`${dir}/c.json`, JSON.stringify({ tools: { jev: true }, notify: { digest: true } }))
process.env.DOBBY_CONFIG = `${dir}/c.json`
process.env.DOBBY_DIR = dir
process.env.JEV_API_KEY = "test-key-not-real"
const { urgent } = await import("../src/notify.ts")

const step = { kind: "ticket", project: "shop", ticket: 7, title: "Add cart", step: "building" } as const
const says = (choice: string, confidence = 1) => (async () => new Response(JSON.stringify({ answers: { urgency: { choice, confidence } } }))) as unknown as typeof fetch

test("Jev urgent promotes a rule-digest message; digest, low confidence or an error keep it in the digest", async () => {
  assert.equal(await urgent("Build failed twice", step, undefined, says("urgent")), true)
  assert.equal(await urgent("building", step, undefined, says("digest")), false)
  assert.equal(await urgent("Build failed twice", step, undefined, says("urgent", 0.5)), false, "under the confidence floor: the rule")
  assert.equal(
    await urgent("x", step, undefined, (async () => {
      throw new Error("down")
    }) as unknown as typeof fetch),
    false,
  )
})

test("a rule-urgent message is never sent to Jev", async () => {
  let n = 0
  const f = (async () => (n++, new Response("{}"))) as unknown as typeof fetch
  assert.equal(await urgent("approve?", { kind: "approval" }, undefined, f), true)
  assert.equal(n, 0)
})
