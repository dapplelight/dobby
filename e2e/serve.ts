// The pilot app for Dobby's own click-through flows (#1734): the built dashboard on a throwaway DOBBY_DIR with a few made-up tickets, at 127.0.0.1:4731.
// Start it with `npm run build:dashboard && node --no-warnings e2e/serve.ts`. Nothing here reads the owner's real data, secrets or projects.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"

const tmp = mkdtempSync(`${tmpdir()}/dobby-flows-`)
process.env.DOBBY_DIR = tmp
process.env.DOBBY_CONFIG = `${tmp}/config.json`
process.env.DOBBY_SECRETS = `${tmp}/vault.txt`
process.env.DOBBY_PROJECTS = `${tmp}/projects`
writeFileSync(process.env.DOBBY_CONFIG, JSON.stringify({ paths: { projects: `${tmp}/projects` } }))
for (const r of ["tally", "shopfront"]) mkdirSync(`${tmp}/projects/${r}/.git`, { recursive: true })

const { open } = await import("../src/db.ts")
const { createDashboard } = await import("../src/dashboard-server.ts")

const db = open(":memory:")
const ago = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString()
const add = (id: number, status: string, title: string, project: string, note?: string, branch?: string) =>
  db
    .prepare("INSERT INTO tickets (id,project,title,status,note,branch,size,priority,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)")
    .run(id, project, title, status, note ?? null, branch ?? null, "M", 50, ago(24), ago(1))
add(412, "approval", "CSV export for reports", "tally", "https://github.com/acme/tally/pull/412", "dobby/412-csv-export")
add(409, "failed", "Login loop on Safari", "tally", "BLOCKED: needs an answer from the owner: keep the old cookie?")
add(205, "running", "Checkout on phone", "shopfront")
const known = { tally: { repo: `${tmp}/projects/tally`, base: "main", paused: false }, shopfront: { repo: `${tmp}/projects/shopfront`, base: "main", paused: false } }

// The flows sign in with this token; it only exists for this run of this throwaway app.
export const TOKEN = "flows-token"
const server = createDashboard(db, { token: TOKEN, projects: (() => known) as never, exec: async () => ({ ok: true, out: "done" }), pollMs: 300 })
server.listen(Number(process.env.PORT) || 4731, "127.0.0.1", () => console.log("dashboard flows app ready"))
