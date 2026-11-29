// Ticket sizes come only from config (owner, 1 Nov): no size name, cost, cap or action in src, any number of sizes, any names.
import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { loadConfig } from "../src/config.ts"

test("no size is hard-coded in src or the dashboard", () => {
  // A size literal next to `size`, an S/M/L enum or list, or an SQL size compare.
  const pattern = String.raw`size ?(===|!==|==|!=) ?["'][A-Z]{1,3}["']|size ?(=|!=) ?'[A-Z]{1,3}'|size: ?["'][A-Z]{1,3}["']|\["S", ?"M"|"S" ?\| ?"M"|BUILD_CAP|SIZE_PCT`
  let hits = ""
  try {
    hits = execFileSync("git", ["grep", "-nE", pattern, "--", "src", "dashboard/src", ":!*.test.*"], { encoding: "utf8" })
  } catch (e) {
    if ((e as { status?: number }).status !== 1) throw e // 1 = no match
  }
  assert.equal(hits, "", `sizes must come from config (src/sizes.ts):\n${hits}`)
})

test("the shipped default list loads when the user sets none", () => {
  const shipped = JSON.parse(readFileSync(new URL("../sizes.defaults.json", import.meta.url), "utf8")).sizes
  assert.deepEqual(loadConfig({ repo: "/nonexistent", private: null }).config.sizes, shipped)
})

test("a user list of any length and names replaces the shipped one; a bad list is refused", () => {
  const dir = mkdtempSync(join(tmpdir(), "sizes-"))
  const mine = [
    { name: "tiny", action: "build", tier: "small", estimatePct: 1, builds: 2 },
    { name: "mid", action: "build", tier: "medium", estimatePct: 4, builds: 3, model: "opus" },
    { name: "huge", action: "ask", tier: "large", estimatePct: 15, builds: 4 },
    { name: "epic", action: "split", tier: "large", estimatePct: 30, builds: 4, budget: 10 },
    { name: "XXL", action: "split", tier: "large", estimatePct: 40, builds: 4 },
  ]
  writeFileSync(join(dir, "ok.json"), JSON.stringify({ sizes: mine }))
  assert.deepEqual(loadConfig({ repo: "/nonexistent", private: join(dir, "ok.json") }).config.sizes, mine)
  writeFileSync(join(dir, "dup.json"), JSON.stringify({ sizes: [mine[0], mine[0]] }))
  const bad = loadConfig({ repo: "/nonexistent", private: join(dir, "dup.json") })
  assert.equal(bad.config.sizes.length, 4) // the shipped list stays
  assert.ok(
    bad.warnings.some((w) => /sizes/.test(w)),
    bad.warnings.join("\n"),
  )
})

test("a project override changes one size for that project only; a bad override is dropped", async () => {
  const { parseOverride, setSizeOverrides, actionOf, buildCap, sizeOf, sizeNames } = await import("../src/sizes.ts")
  const [a, b] = sizeNames()
  assert.deepEqual(parseOverride("action=split model=opus budget=8 builds=2 nope=1"), { action: "split", model: "opus", budget: 8, builds: 2 })
  assert.deepEqual(parseOverride("action=bogus budget=-1 builds=0"), {})
  setSizeOverrides((p) => (p === "acme" ? { [a]: { action: "ask", builds: 1, model: "opus" } } : undefined))
  try {
    assert.equal(actionOf(a, "acme"), "ask")
    assert.equal(buildCap(a, "acme"), 1)
    assert.equal(sizeOf(a, "acme")?.model, "opus")
    assert.equal(actionOf(a, "other"), "build") // another project: the config list as is
    assert.equal(actionOf(a), "build")
    assert.equal(actionOf(b, "acme"), actionOf(b)) // only the named size changes
    const { withAction } = await import("../src/sizes.ts")
    assert.ok(withAction("ask", "acme").includes(a) && !withAction("build", "acme").includes(a)) // lists follow the project's override
    assert.ok(withAction("build", "other").includes(a) && withAction("build").includes(a))
  } finally {
    setSizeOverrides(() => undefined)
  }
})

test("dobby init copies the shipped sizes into the user's config, and keeps a list they already have", async () => {
  const { saveSettings } = await import("../src/setup-steps.ts")
  const f = join(mkdtempSync(join(tmpdir(), "sizes-init-")), "config.json")
  const shipped = JSON.parse(readFileSync(new URL("../sizes.defaults.json", import.meta.url), "utf8")).sizes
  const s = { preset: "balanced", auto: "off", deploy: "ask" } as const
  saveSettings(s, { login: "acme", remotes: [] }, f)
  // a new install: the ticket budget is on from the start (small 1%, medium 3%, large 8% of the week) and the weekly cap is 50%
  const budget = { small: 1, medium: 3, large: 8 } as Record<string, number>
  assert.deepEqual(
    JSON.parse(readFileSync(f, "utf8")).sizes,
    shipped.map((x: { tier: string; budget?: number }) => ({ ...x, budget: x.budget ?? budget[x.tier] })),
  )
  assert.equal(JSON.parse(readFileSync(f, "utf8")).pacing.weekCap, 95)
  const mine = [{ name: "tiny", action: "build", tier: "small", estimatePct: 1, builds: 2 }]
  writeFileSync(f, JSON.stringify({ sizes: mine }))
  saveSettings(s, { login: "acme", remotes: [] }, f)
  assert.deepEqual(JSON.parse(readFileSync(f, "utf8")).sizes, mine)
})
