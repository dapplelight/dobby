// Device check (#965): for a UI ticket in a project with `device_*` lines in its dobby.md, Dobby's own process (on the Mac, outside
// the builder sandbox) builds the app, installs it on a real Android phone over adb and lets an agent tap through the done-when line.
// The agent's only shell command is bin/dobby-adb, which turns a short verb into one adb call pinned to the project's phone and
// package (adbArgs below). Installing and crash reading stay in this file, never the agent's.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"

export type Device = { build: string; apk: string; package: string; serial: string }

/** `device_build`, `device_apk`, `device_package`, `device_serial` in dobby.md: all four, or no device check. */
export function deviceOf(meta: Record<string, string>): Device | undefined {
  const d = { build: meta.device_build, apk: meta.device_apk, package: meta.device_package, serial: meta.device_serial }
  if (!d.build || !d.apk || !d.package || !d.serial) return undefined
  if (!/^[A-Za-z][\w]*(\.[A-Za-z][\w]*)+$/.test(d.package) || !/^[\w.:-]+$/.test(d.serial)) return undefined
  return d as Device
}

/** Where bin/dobby-adb finds the phone, package and screenshot folder of the run in progress (runs are one at a time). */
export const ACTIVE = `${tmpdir()}/dobby-device-active.json`
export type Active = { serial: string; package: string; shots: string }
const readActive = (): Active => JSON.parse(readFileSync(ACTIVE, "utf8"))

const num = (x: string) => /^\d{1,5}$/.test(x)
/** One agent verb as adb arguments (after `-s <serial>`), or the usage line when the verb or its arguments are not allowed. */
export function adbArgs(cmd: string[], a: Active): string[] | string {
  const [op, ...x] = cmd
  switch (op) {
    case "tap":
      return x.length === 2 && x.every(num) ? ["shell", "input", "tap", ...x] : "tap X Y"
    case "swipe":
      return (x.length === 4 || x.length === 5) && x.every(num) ? ["shell", "input", "swipe", ...x] : "swipe X1 Y1 X2 Y2 [MS]"
    case "text":
      return x.length === 1 && /^[\w.@%+-]{1,200}$/.test(x[0]) ? ["shell", "input", "text", x[0]] : "text WORD (letters, digits and . @ % + - _ only; %s types a space)"
    case "key":
      return x.length === 1 && /^(BACK|HOME|ENTER|TAB|DEL|APP_SWITCH)$/.test(x[0]) ? ["shell", "input", "keyevent", `KEYCODE_${x[0]}`] : "key BACK|HOME|ENTER|TAB|DEL|APP_SWITCH"
    case "ui":
      return x.length === 0 ? ["exec-out", "uiautomator", "dump", "/dev/tty"] : "ui"
    case "shot":
      return x.length === 1 && /^[\w-]{1,40}$/.test(x[0]) ? ["exec-out", "screencap", "-p"] : "shot NAME (letters, digits, - _)"
    case "launch":
      return x.length === 0 ? ["shell", "monkey", "-p", a.package, "-c", "android.intent.category.LAUNCHER", "1"] : "launch"
    case "stop":
      return x.length === 0 ? ["shell", "am", "force-stop", a.package] : "stop"
  }
  return USAGE
}
/** True when the app is the window on screen (dumpsys window). Everything but launch and stop needs it, so the agent never sees or taps
 *  the owner's other apps when the phone is in use (seen 9 Nov: a launch did not come to the front and a shot caught another app). */
export const onScreen = (dump: string, pkg: string) => new RegExp(`mCurrentFocus=Window\\{[^}]* ${pkg.replaceAll(".", "\\.")}/`).test(dump)
export const NEEDS_FOCUS = (op: string | undefined) => op !== "launch" && op !== "stop"
export const USAGE = "dobby-adb tap X Y | swipe X1 Y1 X2 Y2 [MS] | text WORD | key BACK|HOME|ENTER|TAB|DEL|APP_SWITCH | ui | shot NAME | launch | stop"

/** The app's own crashes from the crash buffer: each FATAL EXCEPTION block whose Process line names the package. */
export function appCrashes(log: string, pkg: string): string {
  const blocks = log.split(/(?=^.*FATAL EXCEPTION)/m)
  return blocks
    .filter((b) => b.includes(`Process: ${pkg},`) || b.includes(`Process: ${pkg}\n`))
    .join("")
    .trim()
}

type Sh = (cmd: string, cwd: string, keep?: number, ms?: number) => Promise<{ ok: boolean; out: string }>
type Ask = (prompt: string, args: string[]) => Promise<{ ok: boolean; text: string; reason?: string }>
const q = (s: string) => `'${s.replaceAll("'", "'\\''")}'`

// ponytail: one lane per Dobby process; every tick runs in one process, so this serialises the phone. Per-serial lanes if a second phone appears.
let lane: Promise<unknown> = Promise.resolve()

/**
 * Build, install, launch, drive, then read crashes. `skip` = the phone or install was not available (never fails the ticket);
 * otherwise `text` is the agent's verdict text (parseVerdict) and `crash` the app's own crash lines, if any.
 */
export function deviceCheck(o: DeviceRun): Promise<{ skip?: string; text?: string; crash?: string; reason?: string }> {
  const run = lane.then(() => once(o))
  lane = run.catch(() => {})
  return run
}

/** settings: review.sideRunSettings. none (default) = the run loads no .claude settings or hooks from the builder's worktree. */
type DeviceRun = { d: Device; wt: string; shots: string; doneWhen: string; title: string; root: string; sh: Sh; ask: Ask; settleMs?: number; settings?: "none" | "project" }
async function once(o: DeviceRun) {
  const { d, sh } = o
  const adb = (args: string, ms = 60_000) => sh(`adb -s ${q(d.serial)} ${args}`, o.wt, 4000, ms)
  if (d.serial.includes(":") || d.serial.includes("._tcp")) await sh(`adb connect ${q(d.serial)}`, o.wt, 400, 20_000)
  if ((await adb("get-state", 15_000)).out.trim() !== "device") return { skip: `phone ${d.serial} is not reachable over adb` }
  const built = await sh(d.build, o.wt, 3000, 20 * 60_000)
  if (!built.ok) return { text: JSON.stringify({ pass: false, reason: `the device build failed: ${built.out.slice(-1500)}` }) }
  const inst = await adb(`install -r ${q(`${o.wt}/${d.apk}`)}`, 5 * 60_000)
  if (!inst.ok) return { skip: `install on the phone failed: ${inst.out.slice(-300)}` }
  await adb("logcat -b crash -c")
  mkdirSync(o.shots, { recursive: true })
  writeFileSync(ACTIVE, JSON.stringify({ serial: d.serial, package: d.package, shots: o.shots } satisfies Active))
  await adb(`shell monkey -p ${q(d.package)} -c android.intent.category.LAUNCHER 1`)
  await new Promise((r) => setTimeout(r, o.settleMs ?? 3000))
  if (!onScreen((await adb("shell dumpsys window")).out, d.package)) return { skip: "the phone is in use: the app did not come to the front" }
  const tool = `${o.root}bin/dobby-adb`
  const r = await o.ask(prompt(tool, o.title, o.doneWhen, o.shots), [
    "--setting-sources",
    o.settings === "project" ? "project" : "",
    "--tools",
    "Read,Bash",
    "--allowedTools",
    `Read,Bash(${tool}:*)`,
    "--disallowedTools",
    "Edit,Write,NotebookEdit,WebFetch,WebSearch",
  ])
  const crash = appCrashes((await adb("logcat -d -b crash")).out, d.package)
  await adb(`shell am force-stop ${q(d.package)}`)
  return { text: r.ok ? r.text : "", crash, reason: r.ok ? undefined : r.reason }
}

const prompt = (
  tool: string,
  title: string,
  doneWhen: string,
  shots: string,
) => `You are Dobby's Device Tester. The app for this ticket is installed and open on a real Android phone. Use it like a person would and decide whether the ticket's done-when line holds on the device.

TICKET: ${title}
DONE WHEN: ${doneWhen}

Your only shell command is ${tool}:
  ${tool} ui                 the screen's view tree (XML with text, content-desc and bounds="[x1,y1][x2,y2]"); tap the centre of a bounds box
  ${tool} tap X Y            tap
  ${tool} swipe X1 Y1 X2 Y2 [MS]
  ${tool} text WORD          type (use %s for a space)
  ${tool} key BACK|HOME|ENTER|TAB|DEL|APP_SWITCH
  ${tool} shot NAME          screenshot saved as ${shots}/NAME.png; Read that file to see it
  ${tool} launch | stop      open or close the app
Take a shot at each step that matters (6 at most). Only test what the done-when line asks; this is a phone, not a code review.

End with one line of JSON and nothing after it: {"pass": true|false, "reason": "what you saw, naming the screenshots"}`
