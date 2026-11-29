// Device check (#965): config, the agent's adb verbs and what they refuse, crash filtering, the run's flow and one-at-a-time lane.
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"
import { ACTIVE, adbArgs, appCrashes, deviceCheck, deviceOf, NEEDS_FOCUS, onScreen, USAGE } from "../src/device.ts"
import { allowedBy } from "../bin/guard-hook.mjs"

const d = { build: "bun run apk", apk: "out/app.apk", package: "com.example.app", serial: "adb-X._adb-tls-connect._tcp" }
const meta = { device_build: d.build, device_apk: d.apk, device_package: d.package, device_serial: d.serial }
const a = { serial: d.serial, package: d.package, shots: "/tmp/s" }

test("deviceOf: all four lines, a real package name and a plain serial, or no device check", () => {
  assert.deepEqual(deviceOf(meta), d)
  assert.equal(deviceOf({ ...meta, device_apk: "" }), undefined)
  assert.equal(deviceOf({ ...meta, device_package: "com.x; rm -rf /" }), undefined)
  assert.equal(deviceOf({ ...meta, device_serial: "x $(id)" }), undefined)
})

test("adbArgs: the allowed verbs become one adb call pinned to the package", () => {
  assert.deepEqual(adbArgs(["tap", "540", "1200"], a), ["shell", "input", "tap", "540", "1200"])
  assert.deepEqual(adbArgs(["text", "hello%sworld"], a), ["shell", "input", "text", "hello%sworld"])
  assert.deepEqual(adbArgs(["key", "BACK"], a), ["shell", "input", "keyevent", "KEYCODE_BACK"])
  assert.deepEqual(adbArgs(["launch"], a), ["shell", "monkey", "-p", "com.example.app", "-c", "android.intent.category.LAUNCHER", "1"])
  assert.deepEqual(adbArgs(["stop"], a), ["shell", "am", "force-stop", "com.example.app"])
  assert.deepEqual(adbArgs(["shot", "home-1"], a), ["exec-out", "screencap", "-p"])
})

test("adbArgs: every other command or argument is refused before adb runs", () => {
  for (const bad of [
    ["shell", "rm", "-rf", "/sdcard"],
    ["install", "evil.apk"],
    ["uninstall", "com.other"],
    ["pull", "/sdcard/DCIM"],
    ["push", "x", "/sdcard"],
    ["shell", "settings", "put", "global", "adb_enabled", "0"],
    ["shell", "pm", "uninstall", "com.other"],
    ["tap", "1", "2;reboot"],
    ["tap", "1"],
    ["text", "a b"],
    ["text", "$(id)"],
    ["key", "POWER"],
    ["shot", "../../etc/x"],
    ["launch", "com.other"],
    ["stop", "com.other"],
    ["ui", "/sdcard/x"],
    [],
  ])
    assert.equal(typeof adbArgs(bad, a), "string", bad.join(" "))
  assert.equal(adbArgs(["reboot"], a), USAGE)
})

test("the guard hook lets the Device Tester run dobby-adb only, never adb itself", () => {
  const allow = ["/root/bin/dobby-adb:*"]
  assert.equal(allowedBy(["/root/bin/dobby-adb", "tap", "1", "2"], allow), true)
  assert.equal(allowedBy(["adb", "shell", "rm", "-rf", "/sdcard"], allow), false)
  assert.equal(allowedBy(["/root/bin/dobby-adb2", "tap"], allow), false)
})

test("appCrashes keeps only the app's own FATAL EXCEPTION blocks", () => {
  const log =
    "--------- beginning of crash\nE AndroidRuntime: FATAL EXCEPTION: main\nE AndroidRuntime: Process: com.other, PID: 1\nE boom other\nE AndroidRuntime: FATAL EXCEPTION: main\nE AndroidRuntime: Process: com.example.app, PID: 2\nE AndroidRuntime: java.lang.NullPointerException\n"
  const c = appCrashes(log, "com.example.app")
  assert.match(c, /NullPointerException/)
  assert.doesNotMatch(c, /other/)
  assert.equal(appCrashes(log, "com.none"), "")
})

const fake =
  (state: string, calls: string[], crash = "", front = "com.example.app") =>
  async (cmd: string) => {
    calls.push(cmd)
    if (cmd.endsWith("get-state")) return { ok: state === "device", out: state }
    if (cmd.includes("logcat -d -b crash")) return { ok: true, out: crash }
    if (cmd.endsWith("dumpsys window")) return { ok: true, out: `  mCurrentFocus=Window{3d u0 ${front}/x.Main}` }
    return { ok: true, out: "" }
  }
const base = { d, wt: "/wt", doneWhen: "the gallery opens", title: "Gallery screen", root: "/root/", settleMs: 0 }

test("phone not reachable: skipped, nothing built or installed, no agent run", async () => {
  const calls: string[] = []
  let asked = 0
  const r = await deviceCheck({ ...base, shots: mkdtempSync(`${tmpdir()}/s-`), sh: fake("offline", calls), ask: async () => (asked++, { ok: true, text: "" }) })
  assert.match(r.skip ?? "", /not reachable/)
  assert.equal(asked, 0)
  assert.ok(!calls.some((c) => c === d.build || c.includes("install")))
})

test("reachable: build, install, launch, agent with only dobby-adb, then the app's crashes and a stop", async () => {
  const calls: string[] = []
  let args: string[] = []
  const shots = mkdtempSync(`${tmpdir()}/s-`)
  const crash = "E AndroidRuntime: FATAL EXCEPTION: main\nE AndroidRuntime: Process: com.example.app, PID: 9\nE x\n"
  const r = await deviceCheck({ ...base, shots, sh: fake("device", calls, crash), ask: async (_p, x) => ((args = x), { ok: true, text: '{"pass": true, "reason": "ok"}' }) })
  assert.equal(r.text, '{"pass": true, "reason": "ok"}')
  assert.match(r.crash ?? "", /PID: 9/)
  assert.ok(calls.includes(d.build) && calls.some((c) => c.includes("install -r '/wt/out/app.apk'")) && calls.at(-1)!.includes("force-stop 'com.example.app'"))
  assert.deepEqual(args.slice(args.indexOf("--allowedTools"), args.indexOf("--allowedTools") + 2), ["--allowedTools", "Read,Bash(/root/bin/dobby-adb:*)"])
  assert.deepEqual(JSON.parse(readFileSync(ACTIVE, "utf8")), { serial: d.serial, package: d.package, shots })
})

test("runs share one phone: a second check starts only after the first ends", async () => {
  const order: string[] = []
  let release!: () => void
  const gate = new Promise<void>((r) => (release = r))
  const sh = fake("device", [])
  const one = deviceCheck({
    ...base,
    shots: mkdtempSync(`${tmpdir()}/s-`),
    sh,
    ask: async () => {
      order.push("one start")
      await gate
      order.push("one end")
      return { ok: true, text: "" }
    },
  })
  const two = deviceCheck({
    ...base,
    shots: mkdtempSync(`${tmpdir()}/s-`),
    sh,
    ask: async () => {
      order.push("two start")
      return { ok: true, text: "" }
    },
  })
  await new Promise((r) => setTimeout(r, 20))
  release()
  await Promise.all([one, two])
  assert.deepEqual(order, ["one start", "one end", "two start"])
})

test("onScreen: only the app's own window counts; everything but launch and stop needs it", () => {
  assert.equal(onScreen("  mCurrentFocus=Window{3d62f1f u0 com.example.app/com.example.app.MainActivity}", "com.example.app"), true)
  assert.equal(onScreen("  mCurrentFocus=Window{3d62f1f u0 com.anthropic.claude/x.MainActivity}", "com.example.app"), false)
  assert.equal(onScreen("  mCurrentFocus=Window{3d u0 com.example.apps/x}", "com.example.app"), false)
  assert.equal(onScreen("  mCurrentFocus=Window{3d u0 comXexample.app/x}", "com.example.app"), false)
  for (const op of ["tap", "swipe", "text", "key", "ui", "shot"]) assert.equal(NEEDS_FOCUS(op), true, op)
  assert.equal(NEEDS_FOCUS("launch") || NEEDS_FOCUS("stop"), false)
})

test("phone in use (another app in front after launch): skipped, no agent run", async () => {
  let asked = 0
  const r = await deviceCheck({ ...base, shots: mkdtempSync(`${tmpdir()}/s-`), sh: fake("device", [], "", "com.anthropic.claude"), ask: async () => (asked++, { ok: true, text: "" }) })
  assert.match(r.skip ?? "", /in use/)
  assert.equal(asked, 0)
})
