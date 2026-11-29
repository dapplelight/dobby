#!/usr/bin/env node
// The Tester's only browser command: `node bin/qa-shot.mjs WIDTH URL OUT`. The Tester runs unsandboxed, so every argument is checked here
// instead of trusted to a permission pattern: URL = http://localhost or 127.0.0.1 (plain digits port, no user:pass@) or a file inside the
// current directory (the worktree); OUT = /tmp/check-<name>.png; no other playwright option can be passed. Playwright's version comes from
// package.json (the same pin as @playwright/test), never from an argument. npx runs from Dobby's install dir, not the worktree.
import { execFileSync } from "node:child_process"
import { readFileSync, realpathSync } from "node:fs"
import { fileURLToPath } from "node:url"

const die = (m) => {
  console.error(`qa-shot: ${m}`)
  process.exit(2)
}

/** The reason this URL is refused, or "" when it is allowed. cwd = the worktree file: URLs must stay inside. */
export function refuseUrl(raw, cwd = process.cwd()) {
  let u
  try {
    u = new URL(raw)
  } catch {
    return "not a URL"
  }
  if (u.protocol === "http:") {
    if (!/^http:\/\/(localhost|127\.0\.0\.1):\d+(\/|$)/.test(raw)) return "http URLs must look like http://localhost:PORT/... or http://127.0.0.1:PORT/..."
    if (u.username || u.password) return "user or password in the URL"
    return u.hostname === "localhost" || u.hostname === "127.0.0.1" ? "" : "host is not localhost"
  }
  if (u.protocol === "file:") {
    try {
      const f = realpathSync(fileURLToPath(u)),
        root = realpathSync(cwd)
      return f.startsWith(root + "/") ? "" : "file is outside the worktree"
    } catch {
      return "file not found"
    }
  }
  return "only http://localhost:PORT, http://127.0.0.1:PORT or a file in the worktree"
}

export const OUT = /^\/tmp\/check-[A-Za-z0-9_-]+\.png$/

if (import.meta.url === `file://${process.argv[1]}`) {
  const [width, url, out, ...extra] = process.argv.slice(2)
  if (!/^\d{3,4}$/.test(width ?? "") || !url || !out || extra.length) die("usage: qa-shot.mjs WIDTH URL /tmp/check-NAME.png")
  const bad = refuseUrl(url)
  if (bad) die(bad)
  if (!OUT.test(out)) die("output must be /tmp/check-NAME.png (letters, digits, - and _ only)")
  const pin = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).devDependencies["@playwright/test"]
  // ponytail: plain `npx`; Windows needs npx.cmd through a shell
  // cwd = Dobby's own install (this file's parent), never the worktree: npx must not pick up the worktree's node_modules or .npmrc, which the Builder can write
  execFileSync("npx", ["--yes", `playwright@${pin}`, "screenshot", `--viewport-size=${width},${+width < 700 ? 844 : 800}`, url, out], {
    stdio: "inherit",
    cwd: fileURLToPath(new URL("..", import.meta.url)),
  })
}
