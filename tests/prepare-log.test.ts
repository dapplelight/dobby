// Ticket log: every prepare early exit starts a fresh run log, so a re-run never replays the previous run's lines. Offline.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-prepare-log-`)
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/s.txt` // missing: nothing can reach Discord or GitHub
process.env.DOBBY_CONFIG = `${dir}/config.json`
process.env.JEV_API_KEY = ""
mkdirSync(`${dir}/projects/tally`, { recursive: true })
writeFileSync(`${dir}/config.json`, JSON.stringify({ paths: { projects: `${dir}/projects` } }))
writeFileSync(`${dir}/projects/tally/dobby.md`, "---\nbase: main\nverify: npm test\n---\n## Goals\n- Ship")
const { open } = await import("../src/db.ts")
const { addTicket } = await import("../src/lib.ts")
const { compileTicketGraph, thread, Command } = await import("../src/graphs/ticket.ts")

test("two early-exit prepare runs each log their line once", async () => {
  const db = open()
  const { id } = addTicket(db, { project: "tally", title: "Never starts" })
  const app = compileTicketGraph(db)
  const go = async () => (await app.invoke(new Command({ goto: "prepare", update: { ticketId: id } }), thread(id))).log as string[]
  const line = /^prepare: preflight failed/ // the project dir is no git clone: preflight stops it
  const first = await go()
  assert.equal(first.filter((l) => line.test(l)).length, 1, first.join("\n"))
  const second = await go()
  assert.equal(second.filter((l) => line.test(l)).length, 1, second.join("\n"))
})
