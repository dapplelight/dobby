import assert from "node:assert/strict"
import { test } from "node:test"
import { depthFor, riskBump, strictEnough, strictPick } from "../src/graphs/review.ts"

const set = { riskPaths: ["crypto", "migration"] }
const f = (path: string) => [{ path, lines: 10 }]
const jev = (choice: "haiku" | "sonnet" | "opus") => async () => ({ choice, by: "jev" as const, why: "" })

test("a sensitive ticket's reviewer: risk paths and a missing Jev answer stay Opus; else Jev picks, never below Sonnet", async () => {
  assert.equal((await strictPick(set, f("apps/mobile/src/lib/crypto.ts"), jev("haiku"))).choice, "opus")
  assert.equal((await strictPick(set, f("apps/mobile/src/setup.tsx"), jev("haiku"))).choice, "sonnet")
  assert.equal((await strictPick(set, f("apps/mobile/src/setup.tsx"), jev("opus"))).choice, "opus")
  assert.equal((await strictPick(set, f("apps/mobile/src/setup.tsx"), async () => ({ choice: "sonnet" as const, by: "fallback" as const, why: "" }))).choice, "opus")
  assert.ok(strictEnough("sonnet", "jev-strict") && strictEnough("opus") && !strictEnough("sonnet", "fallback") && !strictEnough("sonnet", "jev") && !strictEnough("haiku") && !strictEnough(null))
})

test("Jev off, unsure or offline: Haiku picks the reviewer; a Haiku pick floors to Sonnet on a sensitive ticket; no answer = sonnet", async () => {
  const { choose } = await import("../src/graphs/review.ts")
  const pr = { title: "tweak footer", headRefName: "feat/x", body: "", author: { login: "someone" } } as Parameters<typeof choose>[1]
  const down = (async () => {
    throw new Error("down")
  }) as unknown as typeof fetch
  assert.deepEqual(await choose("ownerdev/tally", pr, f("src/footer.tsx"), false, down, { haiku: async () => "Opus." }), {
    choice: "opus",
    by: "haiku",
    why: "Haiku: opus (Jev off for this project), 1 files, 10 lines",
  })
  assert.equal((await choose("ownerdev/tally", pr, f("src/footer.tsx"), true, down, { haiku: async () => "haiku" })).by, "haiku")
  assert.equal((await choose("ownerdev/tally", pr, f("src/footer.tsx"), true, down, { haiku: async () => "no idea" })).choice, "sonnet")
  assert.equal(
    (
      await choose("ownerdev/tally", pr, f("src/footer.tsx"), true, down, {
        haiku: async () => {
          throw new Error("x")
        },
      })
    ).by,
    "fallback",
  )
  const p = await strictPick(set, f("src/setup.tsx"), async () => ({ choice: "haiku" as const, by: "haiku" as const, why: "" }))
  assert.deepEqual([p.choice, p.by], ["sonnet", "jev-strict"])
})

test("review.strictReviewer sonnet: a risk path, deep depth and a missing Jev answer never move a review to Opus; opus keeps today's bump", () => {
  const base = { riskBump: true, riskPaths: ["crypto", "migration"], depth: "auto" as const, quickPaths: [], deepLines: 800, deepFiles: 40, secondReviewer: "sonnet" as const }
  const files = f("apps/mobile/src/lib/crypto.ts")
  const sonnet = { choice: "sonnet" as const, by: "rule" as const, why: "sensitive ticket: review.strictReviewer is sonnet" }
  const both = { ...base, strictReviewer: "sonnet", reviewer: "sonnet" }
  const p = riskBump(both, files, sonnet, true)
  assert.equal(p.choice, "sonnet")
  assert.match(p.why, /^touches apps\/mobile\/src\/lib\/crypto\.ts: kept on sonnet \(review\.strictReviewer is sonnet\)$/)
  const d = depthFor(both as typeof base, [{ path: "a.ts", lines: 5000 }], p, true)
  assert.deepEqual([d.choice, d.depth?.level, d.depth?.second], ["sonnet", "deep", "sonnet"])
  assert.equal(riskBump(both, files, sonnet, false).choice, "sonnet", "reviewer sonnet + strictReviewer sonnet: a plain PR stays on sonnet too")
  assert.equal(riskBump({ ...both, strictReviewer: "opus" }, files, { ...sonnet, why: "" }, false).choice, "opus", "strictReviewer opus keeps the risk bump")
  assert.equal(riskBump({ ...both, reviewer: "auto" }, files, { ...sonnet, why: "" }, false).choice, "opus", "a non-sensitive auto review can still bump")
  assert.ok(strictEnough("sonnet", "rule", true) && !strictEnough("sonnet", "rule"))
})
