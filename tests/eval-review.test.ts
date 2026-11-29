// dobby eval-review: answer keys, clean controls, tune/test split, per-stage recall and replay stability. Offline: the reviewer is a fake.
import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

process.env.DOBBY_DIR = mkdtempSync(`${tmpdir()}/dobby-evrev-`)
const E = await import("../src/eval-review.ts")

const bug = (id: string, ...key: { path: string; from?: number; to?: number }[]) => ({ id, project: "tally", base: "b", head: "h", key })
const clean = (id: string) => ({ id, project: "tally", base: "b", head: "h" })

test("a finding hits a key line inside from..to plus slack, in the same file only", () => {
  const k = { path: "src/a.ts", from: 10, to: 12 }
  assert.ok(E.onKey(k, { path: "src/a.ts", line: 11 }))
  assert.ok(E.onKey(k, { path: "./src/a.ts", line: 15 }), "slack of 3 lines")
  assert.ok(!E.onKey(k, { path: "src/a.ts", line: 16 }))
  assert.ok(!E.onKey(k, { path: "src/b.ts", line: 11 }))
  assert.ok(E.onKey({ path: "src/a.ts" }, { path: "src/a.ts", line: 900 }), "no lines = anywhere in the file")
})

test("pick takes the first N bugs and M controls", () => {
  const all = [bug("b1", { path: "x" }), bug("b2", { path: "x" }), bug("b3", { path: "x" }), clean("c1"), clean("c2")]
  assert.deepEqual(
    E.pick(all, { ...E.DEFAULTS, cases: 2, controls: 1 }).map((c) => c.id),
    ["b1", "b2", "c1"],
  )
  assert.equal(E.DEFAULTS.cases, 20)
  assert.equal(E.DEFAULTS.controls, 10)
  assert.equal(E.DEFAULTS.runs, 2)
})

test("the split is stable per id, honours the case's own split, and follows testPercent", () => {
  assert.equal(E.splitOf(bug("x", { path: "p" })), E.splitOf(bug("x", { path: "p" })))
  assert.equal(E.splitOf({ ...clean("a"), split: "test" }, 0), "test")
  const ids = Array.from({ length: 200 }, (_, i) => `case-${i}`)
  assert.ok(ids.every((id) => E.splitOf(clean(id), 0) === "tune"))
  assert.ok(ids.every((id) => E.splitOf(clean(id), 100) === "test"))
  const test_ = ids.filter((id) => E.splitOf(clean(id), 50) === "test").length
  assert.ok(test_ > 60 && test_ < 140, `about half held out, got ${test_}`)
})

test("recall is per stage, controls give the false-alarm rate, and runs that disagree are unstable", async () => {
  const cases = [
    { ...bug("found-only", { path: "a.ts", from: 5 }), split: "tune" as const }, // seen but not blocking
    { ...bug("blocked", { path: "b.ts", from: 9 }, { path: "b.ts", from: 40 }), split: "test" as const }, // one of two key lines blocking
    { ...clean("quiet"), split: "test" as const },
    { ...clean("noisy"), split: "test" as const }, // blocks on a clean change
    { ...clean("flaky"), split: "tune" as const }, // blocks on run 1 only
  ]
  const says: Record<string, (run: number) => { found: { path: string; line: number }[]; blocking: { path: string; line: number }[] }> = {
    "found-only": () => ({ found: [{ path: "a.ts", line: 5 }], blocking: [] }),
    blocked: () => ({
      found: [
        { path: "b.ts", line: 9 },
        { path: "b.ts", line: 41 },
      ],
      blocking: [{ path: "b.ts", line: 8 }],
    }),
    quiet: () => ({ found: [], blocking: [] }),
    noisy: () => ({ found: [{ path: "z.ts", line: 1 }], blocking: [{ path: "z.ts", line: 1 }] }),
    flaky: (run) => ({ found: [], blocking: run === 1 ? [{ path: "z.ts", line: 1 }] : [] }),
  }
  let calls = 0
  const out = await E.evalReview(cases, {
    review: async (c, run) => {
      calls++
      return says[c.id](run)
    },
  })
  assert.equal(calls, 10, "5 cases x 2 runs")
  const by = Object.fromEntries(E.summarize(out).map((s) => [s.split, s]))
  assert.deepEqual(by.all.recall, { found: (100 * 3) / 3, blocking: 33 }) // 3 key lines: all found, 1 blocking
  assert.equal(by.test.recall.found, 100, "both key lines of the test bug")
  assert.equal(by.test.recall.blocking, 50)
  assert.equal(by.tune.recall.blocking, 0)
  assert.equal(by.test.falseAlarm, 50, "noisy blocks, quiet does not")
  assert.equal(by.tune.falseAlarm, 50, "flaky blocked in one of two runs")
  assert.equal(by.tune.unstable, 1)
  assert.equal(by.test.unstable, 0)
  assert.match(E.text(out), /Adjust the reviewer on tune only/)
})

test("a stop (spend cap) keeps the results so far, and save writes json and text", async () => {
  const out: import("../src/eval-review.ts").Result[] = []
  let n = 0
  await assert.rejects(
    E.evalReview([bug("a", { path: "p" }), bug("b", { path: "p" })], { review: async () => ({ found: [], blocking: [] }) }, { ...E.DEFAULTS, runs: 1 }, out, () => {
      if (++n > 1) throw new Error("capped")
    }),
    /capped/,
  )
  assert.deepEqual(
    out.map((r) => r.id),
    ["a"],
  )
  const f = E.save(`${process.env.DOBBY_DIR}/eval-review`, out)
  assert.ok(existsSync(f.replace(/json$/, "txt")))
  assert.equal(JSON.parse(readFileSync(f, "utf8")).results.length, 1)
})

test("readCases names a bad entry", () => {
  const f = `${process.env.DOBBY_DIR}/cases.json`
  writeFileSync(f, JSON.stringify([clean("a"), { id: "b", project: "tally", base: "x" }]))
  assert.throws(() => E.readCases(f), /case 1 needs "head"/)
  writeFileSync(f, JSON.stringify([clean("a"), clean("a")]))
  assert.throws(() => E.readCases(f), /duplicate case id a/)
  writeFileSync(f, JSON.stringify([clean("a"), bug("b", { path: "p" })]))
  assert.equal(E.readCases(f).length, 2)
})
