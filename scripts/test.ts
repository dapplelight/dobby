// `npm test`: runs the suite with TMPDIR pointed at one per-run folder that is removed at the end, so the ~3,200 mkdtemp calls in
// the tests never leak into the machine's temp dir (ticket #2372). Pass extra node:test args after `--`.
import { spawnSync } from "node:child_process"
import { mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const tmp = mkdtempSync(join(tmpdir(), "dobby-test-"))
const files = process.argv.length > 2 ? process.argv.slice(2) : readdirSync("tests").filter((f) => f.endsWith(".test.ts")).map((f) => join("tests", f))
let code = 1
try {
  // TZ is fixed: some tests print local times, and CI runs on UTC.
  const r = spawnSync(process.execPath, ["--no-warnings", "--test", "--test-concurrency=2", "--test-reporter=dot", ...files], { stdio: "inherit", env: { ...process.env, TZ: "Asia/Kolkata", TMPDIR: tmp, TMP: tmp, TEMP: tmp } })
  code = r.status ?? 1
} finally { rmSync(tmp, { recursive: true, force: true }) }
process.exit(code)
