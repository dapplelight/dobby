import assert from "node:assert/strict"
import { test } from "node:test"
import { mkdtempSync, writeFileSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { decide, pinsOf } from "../bin/guard-hook.mjs"
import { customRoles, parseRole, roleRunArgs, rolePrompt, runRole, takes, tryLocks } from "../src/custom-roles.ts"
import { open } from "../src/db.ts"
import { roleArgs } from "../src/lib.ts"
import { deviceRoleSetting, sandboxMode } from "../src/sandbox.ts"

const QA = `---
model: sonnet
tools: Read, Grep, Glob
commands: adb, maestro
files: .maestro/**
locks: ANDROID_SERIAL=emulator-5554
max: 1
wait: 0
projects: shop
tickets: 851-855, 877
label: device-qa
skills: maestro-flows
---
You are the Device QA. Try the change on the emulator with maestro and adb.`

test("custom roles: a role file becomes tools, commands, files, locks and the tickets it takes", () => {
  const r = parseRole("device-qa", QA)
  assert.deepEqual(r.commands, ["adb:*", "maestro:*"])
  assert.deepEqual(r.tools, ["Read", "Grep", "Glob", "Bash", "Edit", "Write"])
  assert.deepEqual(r.pins, { ANDROID_SERIAL: "emulator-5554" })
  assert.deepEqual(r.tickets, [851, 852, 853, 854, 855, 877])
  assert.equal(r.max, 1)
  assert.ok(takes(r, { id: 853, project: "shop", title: "Checkout button" }))
  assert.ok(takes(r, { id: 900, project: "shop", title: "[Device-QA] Cart total" }), "the label picks too")
  assert.ok(!takes(r, { id: 900, project: "shop", title: "Cart total" }))
  assert.ok(!takes(r, { id: 853, project: "other", title: "Checkout button" }), "projects narrows")
  const args = roleRunArgs(r)
  assert.equal(args[args.indexOf("--tools") + 1], "Read,Grep,Glob,Bash,Edit,Write")
  assert.deepEqual(roleArgs(args).bash, ["adb:*", "maestro:*"], "the guard gets exactly its commands")
  assert.match(args[args.indexOf("--allowedTools") + 1], /Edit\(\.maestro\/\*\*\)/)
  assert.match(rolePrompt(r, { id: 853, title: "Checkout", done_when: "it works" }, "/nowhere"), /pinned: ANDROID_SERIAL=emulator-5554/)
})

test("custom roles: unsafe files are refused with the reason", () => {
  const role = (front: string) => () => parseRole("x", `---\n${front}\n---\nDo it.`)
  assert.throws(role("commands: adb\nlocks: ANDROID_SERIAL=R58M123ABC"), /must be an emulator/)
  assert.throws(role("commands: adb"), /need a pinned device/)
  assert.throws(role("commands: *"), /not allowed/)
  assert.throws(role("commands: dobby approve"), /not allowed/)
  assert.throws(role("commands: gh"), /not allowed/)
  assert.throws(role("tools: Read, WebFetch"), /WebFetch/)
  assert.throws(role("tools: Bash"), /commands: line/)
  assert.throws(role("tools: Edit"), /files: line/)
  assert.throws(role("files: ../other/**"), /inside the repo/)
  assert.throws(role("locks: DOBBY_ROOT=x"), /cannot be pinned/)
  assert.throws(role("stage: review"), /not supported/)
  assert.throws(role("max: 0"), /max/)
  assert.throws(() => parseRole("x", "---\nmodel: sonnet\n---\n"), /instructions/)
})

test("custom roles: only non-built-in files in the roles folder count; broken ones are reported", () => {
  const dir = mkdtempSync(`${tmpdir()}/roles-`),
    built = mkdtempSync(`${tmpdir()}/builtin-`)
  writeFileSync(`${built}/checker.md`, "x")
  writeFileSync(`${dir}/checker.md`, "---\n---\nan edited built-in") // the owner's edit of the Tester, not a custom role
  writeFileSync(`${dir}/device-qa.md`, QA)
  writeFileSync(`${dir}/broken.md`, "---\ntools: WebSearch\n---\nx")
  symlinkSync(`${dir}/device-qa.md`, `${dir}/linked.md`)
  const { roles, errors } = customRoles(dir, built)
  assert.deepEqual(
    roles.map((r) => r.name),
    ["device-qa"],
  )
  assert.equal(errors.length, 2)
  assert.deepEqual(customRoles(`${dir}/missing`, built), { roles: [], errors: [] })
})

test("custom roles: one at a time, and a lock is held across roles until released", () => {
  const db = open(":memory:")
  const a = parseRole("device-qa", QA),
    b = parseRole("qa-two", QA.replace("max: 1", "max: 2"))
  const rel = tryLocks(db, a)
  assert.ok(rel)
  assert.equal(tryLocks(db, a), null, "max 1: a second run waits")
  assert.equal(tryLocks(db, b), null, "another role pinning the same emulator waits for its lock")
  assert.equal((db.prepare("SELECT COUNT(*) n FROM kv WHERE k LIKE 'role:qa-two:%'").get() as { n: number }).n, 0, "all or none: its slot is given back")
  rel!()
  const again = tryLocks(db, b)
  assert.ok(again)
  again!()
})

test("custom roles: run keeps changes inside its files (committed) and undoes the rest; busy locks skip", async () => {
  const db = open(":memory:")
  const r = parseRole("device-qa", QA)
  const calls: string[][] = []
  let status = " M src/app.ts\0"
  const git = async (args: string[]) => {
    calls.push(args)
    if (args[0] === "status") return { ok: true, out: status }
    if (args[0] === "ls-files") return { ok: args.includes("src/pay.ts"), out: "" }
    return { ok: true, out: "" }
  }
  const ask = async (_p: string, args: string[], pins: Record<string, string>) => {
    assert.deepEqual(pins, { ANDROID_SERIAL: "emulator-5554" })
    assert.ok(args.includes("--allowedTools"))
    status = " M src/app.ts\0 M src/pay.ts\0?? .maestro/checkout.yaml\0?? notes.txt\0"
    return { ok: true, text: '{"pass": true, "reason": "flow ran"}' }
  }
  const out = await runRole({ r, t: { id: 853, title: "Checkout", done_when: "works" }, wt: "/wt", db, git, ask })
  assert.deepEqual(out.committed, [".maestro/checkout.yaml"])
  assert.deepEqual(out.reverted, ["src/pay.ts", "notes.txt"], "src/app.ts was dirty before the run: left alone")
  assert.ok(calls.some((c) => c.join(" ") === "checkout HEAD -- src/pay.ts"))
  assert.ok(calls.some((c) => c.join(" ") === "clean -fq -- notes.txt"))
  assert.ok(calls.some((c) => c[0] === "commit"))
  assert.equal((db.prepare("SELECT COUNT(*) n FROM kv").get() as { n: number }).n, 0, "locks released after the run")

  const held = tryLocks(db, r)
  const busy = await runRole({
    r,
    t: { id: 853, title: "Checkout", done_when: "works" },
    wt: "/wt",
    db,
    git,
    ask: async () => {
      throw new Error("must not run")
    },
  })
  assert.match(busy.skip ?? "", /ANDROID_SERIAL=emulator-5554/)
  held!()
})

test("custom roles: a device role runs env-only (adb and maestro cannot work in the OS sandbox); others stay sandboxed", () => {
  const pin = { ANDROID_SERIAL: "emulator-5554" }
  assert.equal(sandboxMode("role:device-qa", deviceRoleSetting("role:device-qa", pin, undefined), "build", true), "env-only")
  assert.equal(sandboxMode("role:device-qa", deviceRoleSetting("role:device-qa", pin, "on"), "build", true), "env-only")
  assert.equal(sandboxMode("role:device-qa", deviceRoleSetting("role:device-qa", pin, " OFF "), "build", true), "off", "the owner's off stays off")
  assert.equal(sandboxMode("role:house-rules", deviceRoleSetting("role:house-rules", {}, undefined), "build", true), "on")
  assert.equal(deviceRoleSetting("build", pin, undefined), undefined, "only custom roles")
})

test("custom roles: always sandboxed; the guard holds the pinned device", () => {
  assert.notEqual(sandboxMode("role:device-qa", undefined, "build", true), "off")
  assert.equal(sandboxMode("check", undefined, "build", true), "off")
  const pins = pinsOf('{"ANDROID_SERIAL":"emulator-5554"}')
  const ctx = { cwd: "/wt", wtRoot: "/wt", home: "/Users/me", dobbyRoot: "/d", dataDir: "/data", branch: () => "x", allow: ["adb:*", "maestro:*"], pins }
  const ok = (c: string) => decide(c, ctx).allow === true
  for (const c of [
    "adb shell input tap 1 2",
    "adb -s emulator-5554 shell pm list packages",
    "maestro --device emulator-5554 test .maestro/flow.yaml",
    "maestro --udid=emulator-5554 test f.yaml",
    "ANDROID_SERIAL=emulator-5554 adb devices",
    "maestro --version",
  ])
    assert.ok(ok(c), c)
  for (const c of [
    "adb -s R58M123ABC shell ls",
    "adb -d shell ls",
    "adb -e shell ls",
    "adb connect 10.0.0.5:5555",
    "adb -H otherhost devices",
    "maestro test f.yaml",
    "maestro --device R58M123 test f.yaml",
    "ANDROID_SERIAL=R58M123 adb shell ls",
    "export ANDROID_SERIAL=R58M123",
    "env ANDROID_SERIAL='R58' adb shell ls",
    "unset ANDROID_SERIAL",
    "cat /etc/hosts",
    "dobby approve 853",
  ])
    assert.ok(!ok(c), c)
  assert.deepEqual(pinsOf("nope"), {})
})
