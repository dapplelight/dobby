// SWE-bench script: dataset paging, report parsing and the benchmark page. Offline: a fake dataset server, no Claude, no Docker.
import assert from "node:assert/strict"
import { test } from "node:test"
import { load, render, resolvedIds, reusable, type Instance } from "../scripts/swe-bench.ts"

const inst = (n: number): Instance => ({ instance_id: `a__b-${n}`, repo: "a/b", base_commit: "abc", problem_statement: "bug" })

test("load: pages 100 rows at a time and stops at n", async () => {
  const urls: string[] = []
  const rows = await load(150, undefined, async (u) => {
    urls.push(u)
    const off = Number(u.match(/offset=(\d+)/)![1]),
      len = Number(u.match(/length=(\d+)/)![1])
    return { rows: Array.from({ length: len }, (_, k) => ({ row: inst(off + k) })) }
  })
  assert.equal(rows.length, 150)
  assert.equal(rows[149].instance_id, "a__b-149")
  assert.deepEqual(
    urls.map((u) => u.match(/offset=(\d+)&.*length=(\d+)/)!.slice(1)),
    [
      ["0", "100"],
      ["100", "50"],
    ],
  )
})

test("resolvedIds reads the harness report", () => {
  assert.deepEqual([...resolvedIds(JSON.stringify({ resolved_ids: ["x", "y"], unresolved_ids: ["z"] }))], ["x", "y"])
})

test("render: pass rate, cost per task and per resolved task", () => {
  const md = render(
    "sonnet",
    [
      { id: "a__b-1", model: "sonnet", patch: "p", cost: 1, ms: 60_000, note: "", resolved: true },
      { id: "a__b-2", model: "sonnet", patch: "", cost: 0.5, ms: 30_000, note: "no change", resolved: false },
      { id: "a__b-3", model: "sonnet", patch: "p", cost: 1.5, ms: 90_000, note: "", resolved: false },
      { id: "a__b-4", model: "sonnet", patch: "p", cost: 1, ms: 60_000, note: "", resolved: true },
    ],
    "2026-11-15T00:00:00Z",
    true,
  )
  assert.match(md, /Pass rate: \*\*2\/4 \(50\.0%\)\*\*/)
  assert.match(md, /Cost per task: \*\*\$1\.00\*\* \(\$4\.00 total\)/)
  assert.match(md, /Cost per resolved task: \$2\.00/)
  assert.match(md, /\| a__b-2 \| no \| \$0\.50 \| 30s \| no change \|/)
  assert.match(render("sonnet", [], "2026-11-15T00:00:00Z", false), /not scored/)
})

test("reusable: only a result built by the same model is reused", () => {
  const r = { id: "a__b-1", model: "sonnet", patch: "p", cost: 1, ms: 1, note: "" }
  assert.equal(reusable(r, "sonnet"), true)
  assert.equal(reusable(r, "opus"), false)
  assert.equal(reusable({ ...r, model: undefined as unknown as string }, "sonnet"), false) // written before results carried a model
  assert.equal(reusable(undefined, "sonnet"), false)
})
