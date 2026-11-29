// `npm test`: runs the suite with TMPDIR pointed at one per-run folder that is removed at the end, so the ~3,200 mkdtemp calls in
// the tests never leak into the machine's temp dir (ticket #2372). Pass extra node:test args after `--`.
// --test-force-exit: a file whose tests are done exits even if a timer or child it started is still open (tick.test.ts sat ~30 s on one).
// ponytail: hides the leak instead of closing it; find the open handle if a test ever needs a clean exit.
import { spawnSync } from "node:child_process"
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { testEnv } from "./test-env.ts"
import { affected, importMap, slowFiles, spawnsCli } from "./affected.ts"

// `--changed`: only the test files the changes on this branch (vs origin/main, plus uncommitted) could affect. The full suite still runs before merge.
// A failed git call (no origin/main ref, shallow clone, not a checkout) gives null, never an empty list: "nothing changed" would be a false green.
const git = (...a: string[]) => {
  const r = spawnSync("git", a, { encoding: "utf8" })
  return r.status === 0 ? r.stdout.split("\n").filter(Boolean) : null
}
function pickChanged(all: string[]): string[] {
  const lists = [git("diff", "--name-only", "origin/main...HEAD"), git("diff", "--name-only", "HEAD"), git("ls-files", "--others", "--exclude-standard")]
  if (lists.some((l) => l === null)) {
    console.error(`test:changed: git could not list the changed files (no origin/main ref, shallow clone or not a git checkout); running all ${all.length} test files`)
    return all
  }
  const changed = [...new Set(lists.flat() as string[])]
  const hit = affected(changed, importMap(all), all, (t) => spawnsCli(readFileSync(t, "utf8")))
  if (hit === "all") {
    console.log(`test:changed: scripts, config or shared test files changed; running all ${all.length} test files`)
    return all
  }
  if (!hit.length) {
    console.log("test:changed: no test file is affected by your changes")
    process.exit(0)
  }
  for (const [t, why] of hit) console.log(`test:changed: ${t} (${why})`)
  return hit.map(([t]) => t)
}

const tmp = mkdtempSync(join(tmpdir(), "dobby-test-"))
const args = process.argv.slice(2),
  changedMode = args[0] === "--changed"
const all = readdirSync("tests")
  .filter((f) => f.endsWith(".test.ts"))
  .map((f) => join("tests", f))
const files = changedMode ? pickChanged(all) : args.length ? args : all
const report = join(tmp, "report.xml")
// Heap cap per test process (MB), so one runaway file cannot eat a small CI runner; DOBBY_TEST_MAX_MB overrides it.
const wantMb = Math.floor(Number(process.env.DOBBY_TEST_MAX_MB))
const heapMb = Number.isFinite(wantMb) && wantMb > 0 ? wantMb : 2048
let code = 1
try {
  // testEnv: empty HOME, no keychain, no tokens. TZ is fixed: some tests print local times, and CI runs on UTC.
  const r = spawnSync(
    process.execPath,
    [
      "--no-warnings",
      `--max-old-space-size=${heapMb}`,
      "--test",
      "--test-force-exit",
      "--test-concurrency=2",
      "--test-reporter=dot",
      "--test-reporter=junit",
      "--test-reporter-destination=stdout",
      `--test-reporter-destination=${report}`,
      ...files,
    ],
    { stdio: "inherit", env: testEnv(tmp) },
  )
  code = r.status ?? 1
  // Budget: a file over 5 s is only listed, never a failure.
  try {
    for (const [f, secs] of slowFiles(readFileSync(report, "utf8"))) console.log(`slow: ${f.replace(`${process.cwd()}/`, "")} ${secs.toFixed(1)}s (budget 5s)`)
  } catch {}
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
process.exit(code)
