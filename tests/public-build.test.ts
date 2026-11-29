// The public npm build (DOBBY_PUBLIC=1) leaves dashboard/ out of `npm pack`; the normal build keeps it. Runs against a small fixture
// package that reuses the real "files" list, so no vite build is needed.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("..", import.meta.url))

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "dobby-public-build-"))
  const { files } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "fixture", version: "1.0.0", files }))
  for (const f of ["dist/cli.js", "dashboard/dist/index.html", "dashboard/dist/assets/app.js"]) {
    mkdirSync(join(dir, f, ".."), { recursive: true })
    writeFileSync(join(dir, f), "x")
  }
  return dir
}
// The npm cache sits next to the fixture, so the check needs no write access to ~/.npm.
const packed = (dir: string): string[] =>
  JSON.parse(execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts", "--cache", `${dir}-cache`], { cwd: dir, encoding: "utf8" }))[0].files.map((f: { path: string }) => f.path)

test("public build: no packed path starts with dashboard/; the normal build still packs dashboard/dist", () => {
  const dir = fixture()
  try {
    const normal = packed(dir)
    assert.ok(normal.includes("dashboard/dist/index.html"), normal.join("\n"))
    execFileSync(process.execPath, ["--no-warnings", join(root, "scripts/build-dashboard.ts")], { cwd: dir, env: { ...process.env, DOBBY_PUBLIC: "1" }, stdio: "pipe" })
    const pub = packed(dir)
    assert.deepEqual(
      pub.filter((p) => p.startsWith("dashboard/")),
      [],
      pub.join("\n"),
    )
    assert.ok(pub.includes("dist/cli.js")) // the rest of the package is untouched
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(`${dir}-cache`, { recursive: true, force: true })
  }
})

test("with no dashboard files, the server still starts: / says the dashboard is not in this package, assets are 404", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dobby-no-dashboard-"))
  process.env.DOBBY_DIR = dir
  process.env.DOBBY_SECRETS = `${dir}/none.txt`
  process.env.DOBBY_CONFIG = `${dir}/config.json`
  const { open } = await import("../src/db.ts")
  const { createDashboard } = await import("../src/dashboard-server.ts")
  const server = createDashboard(open(":memory:"), { token: "t".repeat(24), dist: `${dir}/dashboard/dist`, pollMs: 30, heartbeatMs: 5000 })
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok))
  try {
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
    const page = await fetch(base + "/")
    assert.equal(page.status, 200)
    assert.match(await page.text(), /does not include the dashboard/)
    assert.equal((await fetch(base + "/assets/app.js")).status, 404)
  } finally {
    server.closeAllConnections()
    server.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
