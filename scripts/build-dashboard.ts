// Part of `npm run build`. DOBBY_PUBLIC=1 is the public npm build: it leaves the dashboard out, so `dashboard/dist` and `dashboard-next/dist` are removed (a stale
// one from an earlier build must not get packed) and `npm pack` has no dashboard/ path. Any other value builds it, as before.
// Runs from the package root, as npm scripts do.
import { execFileSync } from "node:child_process"
import { rmSync } from "node:fs"
import { fileURLToPath } from "node:url"

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.env.DOBBY_PUBLIC === "1") {
    rmSync("dashboard/dist", { recursive: true, force: true })
    rmSync("dashboard-next/dist", { recursive: true, force: true })
    console.log("DOBBY_PUBLIC=1: dashboard left out of the package")
  } else {
    const script = (p: string) => fileURLToPath(new URL(p, import.meta.url))
    execFileSync(process.execPath, [script("../node_modules/vite/bin/vite.js"), "build", "--config", "dashboard/vite.config.ts"], { stdio: "inherit" })
    execFileSync(process.execPath, ["--no-warnings", script("./check-bundle.ts")], { stdio: "inherit" })
    execFileSync(process.execPath, [script("../node_modules/vite/bin/vite.js"), "build", "--config", "dashboard-next/vite.config.ts"], { stdio: "inherit" }) // the new dashboard (setting dashboard.next)
  }
}
