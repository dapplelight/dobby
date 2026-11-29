import { test } from "node:test"
import assert from "node:assert/strict"
import { forTester, ownerSteps, OWNER_STEPS } from "../src/owner-steps.ts"

const RULE = "1. scripts/apk.sh builds a release APK with the preview app id 2. Build the APK and paste its path, size and aapt dump badging in the PR 3. docs/release.md says how to run it"
/** Jev answers "person" (at `conf`) for parts matching `re`, "code" for the rest. */
const jev = (re: RegExp, conf = 0.99) =>
  (async (_u: unknown, init: { body: string }) => {
    const state = JSON.parse(init.body).state as string
    return new Response(JSON.stringify({ answers: { where: { choice: re.test(state) ? "person" : "code", confidence: conf } } }))
  }) as unknown as typeof fetch
const KEY = "JEV_" + "API_KEY"
const withKey = async (fn: () => Promise<void>) => {
  process.env[KEY] = "test"
  try {
    await fn()
  } finally {
    delete process.env[KEY]
  }
}

test("ownerSteps: a part only a person can do moves to owner steps; the Tester never sees it", () =>
  withKey(async () => {
    const o = await ownerSteps(RULE, true, jev(/aapt/))
    assert.ok(o)
    assert.deepEqual(o.moved, ["2. Build the APK and paste its path, size and aapt dump badging in the PR"], "inline numbers split")
    assert.ok(o.doneWhen.includes(OWNER_STEPS))
    const t = forTester(o.doneWhen)
    assert.ok(!/aapt/.test(t) && /docs\/release\.md/.test(t) && /scripts\/apk\.sh/.test(t))
  }))

test("ownerSteps: any doubt keeps the rule as written", () =>
  withKey(async () => {
    assert.equal(await ownerSteps(RULE, true, jev(/aapt/, 0.8)), null, "under the floor")
    assert.equal(await ownerSteps(RULE, false, jev(/aapt/)), null, "project's jev off")
    assert.equal(await ownerSteps(RULE, true, jev(/./)), null, "every part a person's: nothing left to build, no rewrite")
  }))

test("ownerSteps: keeps the retry note and runs once", () =>
  withKey(async () => {
    const o = await ownerSteps(`${RULE}\nLast try failed testing: no APK`, true, jev(/aapt/))
    assert.ok(o && o.doneWhen.endsWith("\nLast try failed testing: no APK"))
    assert.ok(forTester(o!.doneWhen).endsWith("Last try failed testing: no APK"))
    assert.equal(await ownerSteps(o!.doneWhen, true, jev(/aapt/)), null, "already split")
  }))
