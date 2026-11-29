// Definition of done (#1735): settings and per-project overrides, the drafted done-when, the feature map (manual command, matching, builder line) and the proof text.
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-done-`)
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/secrets.env`
process.env.DOBBY_CONFIG = `${dir}/config.json`
process.env.DOBBY_PROJECTS = `${dir}/projects`
mkdirSync(`${dir}/projects`)
const D = await import("../src/done.ts")
const { buildPrompt, checkPrompt } = await import("../src/graphs/ticket.ts")

test("defaults keep today's behaviour; a project line overrides, a bad value is ignored", () => {
  const d = D.doneFor(undefined, {})
  assert.equal(d.doneWhenRequired, "draft")
  assert.equal(d.checkOutputMax, 4000)
  assert.equal(d.featureMapToTester, 20)
  const o = D.doneOverrides({ done_when_required: "block", proof_on_pr: "off", check_output_max: "10", feature_map_to_tester: "5", too_vague_action: "nope" })
  assert.deepEqual(o, { doneWhenRequired: "block", proofOnPr: false, featureMapToTester: 5 }) // 10 is under the 500 floor, nope is not a choice
  assert.equal(D.doneFor({ done: o }, { doneWhenRequired: "draft", proofOnPr: true, checkOutputMax: 900 }).doneWhenRequired, "block")
  assert.equal(D.doneFor({ done: o }, { doneWhenRequired: "draft", checkOutputMax: 900 }).checkOutputMax, 900)
  assert.equal(D.doneOverrides({}), undefined)
})

test("parseDraft: a done-when, too vague, or no answer (which must not start a build)", () => {
  assert.deepEqual(D.parseDraft("DONE WHEN: The page shows the total.\nIt updates on save."), { ok: true, text: "The page shows the total.\nIt updates on save." })
  assert.deepEqual(D.parseDraft("TOO VAGUE: which page?"), { ok: false, reason: "which page?" })
  assert.equal(D.parseDraft("Sure! Here you go").ok, false)
  assert.equal(D.parseDraft("").ok, false)
})

test("featuremap: routes by structure, written once and never over an existing map", () => {
  const repo = mkdtempSync(`${tmpdir()}/dobby-done-repo-`)
  for (const f of [
    "src/routes/index.tsx",
    "src/routes/queue.tsx",
    "src/routes/pr.$id.tsx",
    "src/routes/queue.test.tsx",
    "src/routes/_layout.tsx",
    "src/components/nav.tsx",
    "node_modules/x/routes/skip.tsx",
  ]) {
    mkdirSync(`${repo}/${f.replace(/\/[^/]*$/, "")}`, { recursive: true })
    writeFileSync(`${repo}/${f}`, "")
  }
  assert.deepEqual(D.routesOf(repo), ["/", "/pr/:id", "/queue"])
  assert.equal(D.writeFeatureMap("neutral", `${repo}/none`), "Found no pages to map in neutral.")
  assert.equal(existsSync(`${dir}/projects/neutral.features.md`), false)
  assert.equal(D.writeFeatureMap("neutral", repo), "Wrote 3 features to projects/neutral.features.md. Check it, then commit.")
  const map = readFileSync(`${dir}/projects/neutral.features.md`, "utf8")
  assert.match(map, /- Queue \| \/queue \| open \/queue \| /)
  assert.equal(D.writeFeatureMap("neutral", repo), "projects/neutral.features.md already exists. Nothing written.")
  assert.equal(readFileSync(`${dir}/projects/neutral.features.md`, "utf8"), map)
})

test("the Tester gets only the map lines for changed pages, at most max", () => {
  const map = "# head\n\n- Queue | /queue | open /queue | loads\n- Home | / | open / | loads\n- Settings | /settings | open /settings | loads\n- Queue edit | /queue/edit | open it | loads\n"
  const diff = "diff --git a/src/routes/queue.tsx b/src/routes/queue.tsx\n+x\ndiff --git a/README.md b/README.md\n"
  assert.deepEqual(D.changedFiles(diff), ["src/routes/queue.tsx", "README.md"])
  assert.equal(D.featureMapFor(map, D.changedFiles(diff), 20), "- Queue | /queue | open /queue | loads\n- Queue edit | /queue/edit | open it | loads")
  assert.equal(D.featureMapFor(map, D.changedFiles(diff), 1), "- Queue | /queue | open /queue | loads")
  assert.equal(D.featureMapFor(map, D.changedFiles(diff), 0), "")
  assert.equal(D.featureMapFor(map, ["src/other.ts"], 20), "")
  assert.equal(D.featureMapFor("", ["src/routes/queue.tsx"], 20), "")
  assert.match(checkPrompt("role", { title: "t", doneWhen: "d", verify: "v", baseNote: "", summary: "s", diff: "x", features: "- Queue | /queue | a | b" }), /FEATURE MAP[^\n]*\n- Queue \| \/queue/)
  assert.doesNotMatch(checkPrompt("role", { title: "t", doneWhen: "d", verify: "v", baseNote: "", summary: "s", diff: "x" }), /FEATURE MAP/)
})

test("the builder's FEATURE line joins an existing map, never creates one, never repeats a route", () => {
  assert.equal(D.addFeatureLine("nomap", "FEATURE: A | /a | open /a | ok"), false)
  assert.equal(existsSync(`${dir}/projects/nomap.features.md`), false)
  writeFileSync(`${dir}/projects/mapped.features.md`, "# m\n\n- Home | / | open / | loads\n")
  assert.equal(D.addFeatureLine("mapped", "done.\nFEATURE: Reports | /reports | open /reports | a table shows"), true)
  assert.equal(D.addFeatureLine("mapped", "FEATURE: Reports again | /reports | x | y"), false)
  assert.equal(D.addFeatureLine("mapped", "no feature line here"), false)
  assert.equal(readFileSync(`${dir}/projects/mapped.features.md`, "utf8"), "# m\n\n- Home | / | open / | loads\n- Reports | /reports | open /reports | a table shows\n")
  assert.match(D.featureBuilderLine("mapped"), /FEATURE:/)
  assert.equal(D.featureBuilderLine("nomap"), "")
  assert.match(buildPrompt("r", { rules: "", id: 1, title: "t", doneWhen: "d", verify: "v", prd: null, design: null, retry: "", work: "" } as never), /DONE WHEN|d/)
})

test("proof section: table per width, a line per flow, never an empty heading", () => {
  const p = D.proofFrom("looked good /tmp/check-1735-queue-390.png /tmp/check-1735-queue-1280.png", [
    { name: "add ticket", passed: true },
    { name: "edit", passed: false, output: "no button\nmore" },
  ])
  assert.deepEqual(
    p.shots.map((s) => [s.page, s.width]),
    [
      ["queue", 390],
      ["queue", 1280],
    ],
  )
  const s = D.proofSection(p, [390, 1280])
  assert.match(s, /^## Proof\n\n\| Page \| 390px \| 1280px \|/)
  assert.match(s, /\| queue \| check-1735-queue-390 \.png|\| queue \| check-1735-queue-390\.png \| check-1735-queue-1280\.png \|/)
  assert.match(s, /add ticket: passed\nedit: failed, no button$/)
  const img = D.proofSection(D.proofFrom("/tmp/check-1735-queue-390.png"), [390, 1280], "https://shots.example/p/") // qaShotBase set: images, a missing width stays empty
  assert.match(img, /\| queue \| !\[queue 390px\]\(https:\/\/shots\.example\/p\/check-1735-queue-390\.png\) \| {2}\|/)
  assert.equal(D.proofSection(D.proofFrom("nothing"), [390]), "") // no screenshots and no flows: no section at all
  assert.equal(D.prProof("nothing", [390]), "")
  assert.equal(D.proofLine(p), "Proof: 2 screenshots · flows 1/2, edit failed")
  assert.equal(D.proofLine(D.proofFrom("x", [{ name: "a", passed: true }])), "Proof: flows 1/1 passed")
  assert.equal(D.proofLine(D.proofFrom("x")), "")
})

test("flow results in the Tester's verdict reach the PR Proof section and the merged line", async () => {
  const { parseVerdict } = await import("../src/lib.ts")
  const text = `ok\n${JSON.stringify({ pass: true, reason: "Works. /tmp/check-1735-queue-390.png\nFLOW: add ticket | passed | \nFLOW: edit ticket | failed | no Edit button\nmore output" })}`
  const { reason } = parseVerdict(text) // what check() stores in s.verdict, which ship() and shipMerged() read
  assert.deepEqual(D.flowsFrom(reason), [
    { name: "add ticket", passed: true, output: undefined },
    { name: "edit ticket", passed: false, output: "no Edit button" },
  ])
  assert.match(D.prProof(reason, [390, 1280]), /^## Proof\n\n\| Page \| 390px \| 1280px \|[^]*add ticket: passed\nedit ticket: failed, no Edit button\n\n$/)
  assert.equal(D.proofLine(D.proofFrom(reason)), "Proof: 1 screenshot · flows 1/2, edit ticket failed")
  assert.match(checkPrompt("role", { title: "t", doneWhen: "d", verify: "v", baseNote: "", summary: "s", diff: "x", features: "- Queue | /queue | a | b" }), /FLOW: <name> \| passed or failed/)
})
