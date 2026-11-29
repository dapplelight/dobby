// Open-PR overlap in the review walkthrough: two fixture PRs touching the same hunk, neutral repo, gh mocked.
import assert from "node:assert/strict"
import { test } from "node:test"
import { changedRanges, findOverlaps, openPrOverlap, overlapSection, type OpenPr } from "../src/reviewer/overlap.ts"
import { DEFAULTS, resolve } from "../src/reviewer/settings.ts"

const lines = (n: number) => [...Array(n)].map((_, i) => ` line${i + 1}`)
// base file of 40 lines; a patch replaces line 20 (3 lines of context each side, like GitHub's)
const patch = (at: number, to: string) => `@@ -${at - 3},7 +${at - 3},7 @@\n${[...lines(40).slice(at - 4, at - 1), `-line${at}`, `+${to}`, ...lines(40).slice(at, at + 3)].join("\n")}`
const opts = { maxPrs: 20, similarity: 0.6 }

test("changedRanges: a replaced line, a pure insert, and a second hunk", () => {
  assert.deepEqual(changedRanges(patch(20, "x")), [[39, 41]])
  assert.deepEqual(changedRanges("@@ -5,0 +6,2 @@\n+a\n+b"), [[11, 11]])
  assert.equal(changedRanges(`${patch(20, "x")}\n${patch(30, "y")}`).length, 2)
})

test("two PRs that change the same hunk conflict; a different hunk of the same file does not", () => {
  const mine: OpenPr = { number: 11, title: "Rename the footer link", files: [{ path: "src/footer.ts", patch: patch(20, "mine"), lines: 2 }] }
  const same: OpenPr = { number: 12, title: "Change the nav colours", files: [{ path: "src/footer.ts", patch: patch(21, "theirs"), lines: 2 }] }
  const apart: OpenPr = { number: 13, title: "Change the nav colours", files: [{ path: "src/footer.ts", patch: patch(35, "far"), lines: 2 }] }
  const hits = findOverlaps(mine, [same, apart], opts)
  assert.deepEqual(
    hits.map((h) => h.pr.number),
    [12],
  ) // #13 changes line 35: the same file, a clean merge
  const text = overlapSection(mine, hits)
  assert.match(text, /#12 "Change the nav colours": conflicts in `src\/footer.ts` \(1 hunk\)/)
  assert.match(text, /Suggested merge order: #11 \(this PR\), #12/)
  assert.equal(overlapSection(mine, []), "")
})

test("hundreds of shared files: a row lists a few and counts the rest, the whole section stays under the cap", () => {
  const files = (to: string) => [...Array(700)].map((_, i) => ({ path: `src/generated/module-${i}.ts`, patch: patch(20, to), lines: 2 }))
  const mine: OpenPr = { number: 1, title: "Format everything", files: files("a") }
  const hits = [...Array(10)].map((_, i) => ({
    pr: { number: 2 + i, title: "Rename everything", files: files("b") } as OpenPr,
    conflicts: files("a").map((x) => ({ path: x.path, hunks: 1 })),
    duplicate: "",
  }))
  const text = overlapSection(
    mine,
    findOverlaps(
      mine,
      hits.map((h) => h.pr),
      opts,
    ),
  )
  assert.match(text, /\+695 more files/)
  assert.ok(text.length <= 4100, `section is ${text.length} chars`)
})

// gh mock: one open PR list and per-PR file diffs
function gh(prs: object[], files: Record<number, { path: string; patch?: string; additions: number; deletions: number }[]>) {
  const calls: string[][] = []
  const run = (cmd: string, args: string[]) => {
    calls.push([cmd, ...args])
    if (args[0] === "pr") return { ok: true, out: JSON.stringify(prs) }
    const n = Number(/pulls\/(\d+)\/files/.exec(args[2])?.[1])
    return { ok: true, out: (files[n] ?? []).map((f) => JSON.stringify({ path: f.path, patch: f.patch, lines: f.additions + f.deletions })).join("\n") }
  }
  return { run, calls }
}
const f = (path: string, at: number, to: string) => ({ path, patch: patch(at, to), additions: 1, deletions: 1 })

test("openPrOverlap: same hunk = conflict with a merge order; unrelated PRs are not named; gh down = no warning", () => {
  const { run, calls } = gh(
    [
      { number: 7, title: "Tidy the footer", body: "", isDraft: false, files: [{ path: "src/footer.ts", additions: 1, deletions: 1 }] },
      { number: 8, title: "Add a search box", body: "", isDraft: false, files: [{ path: "src/search.ts", additions: 50, deletions: 0 }] },
      { number: 9, title: "Sort the table", body: "", isDraft: false, files: [{ path: "src/footer.ts", additions: 1, deletions: 1 }] },
    ],
    { 5: [f("src/footer.ts", 20, "mine")], 7: [f("src/footer.ts", 20, "theirs")], 9: [f("src/footer.ts", 35, "far away")] },
  )
  const out = openPrOverlap(run, "acme/widgets", 5, { title: "Rename the footer link", baseRefName: "main" }, opts)
  assert.match(out, /^\*\*Other open PRs\*\*/)
  assert.match(out, /- #7 "Tidy the footer": conflicts in `src\/footer.ts` \(1 hunk\)/)
  assert.doesNotMatch(out, /#8|#9/)
  assert.match(out, /Suggested merge order: #5 \(this PR\), #7/) // equal size: the older number first
  assert.ok(!calls.some((c) => c.includes("repos/acme/widgets/pulls/8/files")), "a PR sharing no file is never diffed")
  assert.equal(
    openPrOverlap(() => ({ ok: false, out: "boom" }), "acme/widgets", 5, { title: "x", baseRefName: "main" }, opts),
    "",
  )
})

test("openPrOverlap: the same ticket or a near-identical title is named a duplicate even with no shared file", () => {
  const { run } = gh(
    [
      { number: 20, title: "Fix crash when the cart is empty", body: "", files: [{ path: "src/cart.ts", additions: 3, deletions: 1 }] },
      { number: 21, title: "Handle checkout totals", body: "Closes #88", files: [{ path: "src/totals.ts", additions: 3, deletions: 1 }] },
    ],
    { 5: [f("src/other.ts", 20, "mine")] },
  )
  const out = openPrOverlap(run, "acme/widgets", 5, { title: "Fix crash if the cart is empty", body: "Closes #88", baseRefName: "main" }, opts)
  assert.match(out, /#20 .*possible duplicate \(similar title\)/)
  assert.match(out, /#21 .*possible duplicate \(same ticket #88\)/)
  assert.doesNotMatch(out, /Suggested merge order/) // nothing conflicts: no order to give
})

test("the setting is off by default and every key has a default", () => {
  assert.equal(DEFAULTS.overlap, false)
  assert.deepEqual(resolve({ overlap: true }, "a/b").overlapMaxPrs, 20)
})
