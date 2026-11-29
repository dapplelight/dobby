import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import Database from "better-sqlite3"
import { rollingBackup } from "../src/backup.ts"

test("rolling backup: one file a day, keeps the newest `keep`, 0 = off", () => {
  const dir = mkdtempSync(`${tmpdir()}/dobby-bk-`)
  const db = new Database(":memory:")
  db.exec("create table t(x); insert into t values (1)")
  for (const d of ["2026-11-20", "2026-11-21", "2026-11-22"]) writeFileSync(`${dir}/dobby-${d}.db`, "")
  writeFileSync(`${dir}/notes.txt`, "")
  assert.equal(rollingBackup(db, dir, 0, new Date("2026-11-28T10:00:00Z")), "")
  assert.match(rollingBackup(db, dir, 2, new Date("2026-11-28T10:00:00Z")), /saved .*dobby-2026-11-28\.db, removed 2 older/)
  assert.deepEqual(readdirSync(dir).sort(), ["dobby-2026-11-22.db", "dobby-2026-11-28.db", "notes.txt"])
  assert.equal(new Database(`${dir}/dobby-2026-11-28.db`).prepare("select x from t").pluck().get(), 1)
  assert.equal(rollingBackup(db, dir, 2, new Date("2026-11-28T20:00:00Z")), "")
})
