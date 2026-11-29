// #1734: the app run and the Playwright flows: start/wait/kill, the crash and timeout paths, flow picking, the report, settings, observe vs enforce.
import assert from "node:assert/strict"
import { createServer as createHttp } from "node:http"
import { createServer } from "node:net"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-appcheck-`)
process.env.DOBBY_DIR = `${dir}/data`
process.env.DOBBY_SECRETS = `${dir}/none`
const {
  VERIFY_SKIP,
  parseVerify,
  verifyAsk,
  verifyLine,
  verifyMcp,
  APP_DEFAULTS,
  appCfgFor,
  appFailText,
  appLine,
  flowFiles,
  flowReport,
  flowsAsk,
  flowsFailText,
  flowsLine,
  parseReport,
  playwrightRunner,
  projectApp,
  runFlows,
  withApp,
} = await import("../src/appcheck.ts")
const { open } = await import("../src/db.ts")
const { GATE_DEFAULTS, gate, verifiedLine } = await import("../src/gates.ts")

const port = () =>
  new Promise<number>((r) => {
    const s = createServer().listen(0, () => {
      const p = (s.address() as { port: number }).port
      s.close(() => r(p))
    })
  })
const server = (p: number) => `node -e "require('http').createServer((q,r)=>r.end('ok')).listen(${p})"`
const base = { cwd: dir, env: process.env, pollMs: 50 }
const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

test("withApp: starts the app, waits for the address, runs the checks, then kills the whole group", async () => {
  const p = await port(),
    url = `http://localhost:${p}`
  let pid = 0
  const r = await withApp(
    {
      ...base,
      cmd: server(p),
      url,
      waitMs: 20_000,
      track: (x) => {
        pid = x
        return () => {}
      },
    },
    async () => (await fetch(url)).text(),
  )
  assert.equal(r.app.ok, true)
  assert.equal(r.result, "ok", "the checks ran while the app was up")
  assert.ok(pid > 0)
  await new Promise((s) => setTimeout(s, 200))
  assert.equal(alive(pid), false, "the app is gone after the checks")
  assert.equal(
    await fetch(url, { signal: AbortSignal.timeout(1000) }).then(
      () => true,
      () => false,
    ),
    false,
    "the port is free again",
  )
})

test("withApp: an app that exits on start is a crash with its output; the checks never run", async () => {
  let ran = false
  const r = await withApp({ ...base, cmd: "echo boom: missing module >&2; exit 3", url: `http://localhost:${await port()}`, waitMs: 20_000 }, async () => {
    ran = true
  })
  assert.equal(r.app.ok, false)
  if (!r.app.ok) {
    assert.equal(r.app.why, "crashed")
    assert.match(r.app.out, /boom: missing module/)
  }
  assert.equal(ran, false)
})

test("withApp: an app that never answers times out and is killed", async () => {
  let pid = 0
  const r = await withApp(
    {
      ...base,
      cmd: "sleep 30",
      url: `http://localhost:${await port()}`,
      waitMs: 400,
      track: (x) => {
        pid = x
        return () => {}
      },
    },
    async () => 1,
  )
  assert.deepEqual(r.app.ok === false && r.app.why, "timeout")
  await new Promise((s) => setTimeout(s, 200))
  assert.equal(alive(pid), false)
})

test("withApp: something already on the address is refused, never tested as this build", async () => {
  const foreign = createHttp((_q, r) => r.end("other")).listen(0)
  await new Promise((r) => foreign.once("listening", r))
  const url = `http://localhost:${(foreign.address() as { port: number }).port}`
  let ran = false
  try {
    const r = await withApp({ ...base, cmd: "sleep 30", url, waitMs: 400 }, async () => {
      ran = true
    })
    assert.equal(r.app.ok, false)
    if (!r.app.ok) assert.match(r.app.out, /something already answers at/)
    assert.equal(ran, false)
  } finally {
    foreign.close()
  }
})

test("the words: chat lines, builder text and the trimmed error", () => {
  assert.equal(appLine({ ok: true, ms: 2300 }, "http://localhost:3000", 60), "🌐 App check passed: the app answered in 2.3s") // chat never shows a local address
  assert.equal(appLine({ ok: false, why: "timeout", out: "" }, "http://localhost:3000", 60), "🌐 App check failed: the app did not answer in 60s")
  assert.match(appLine({ ok: false, why: "crashed", out: "x".repeat(900) }, "u", 60), /^🌐 App check failed: the app crashed on start:\n.{400}$/s)
  assert.match(appFailText({ ok: false, why: "crashed", out: "Error: nope" }, "u", 60, 4000), /^The app crashed on start:\nError: nope$/)
  assert.equal(appFailText({ ok: true, ms: 1 }, "u", 60, 4000), "")
  const fl = [
    { file: "e2e/flows/a.spec.ts", ok: true, steps: [], failedAt: -1, error: "", shot: "" },
    { file: "e2e/flows/b.spec.ts", ok: false, steps: ["Go to /", "Click Save"], failedAt: 1, error: "timeout", shot: "" },
  ]
  assert.equal(flowsLine(fl), "🧭 Flows: 1 passed, 1 failed (b.spec.ts)")
  assert.match(flowsFailText([fl[1]], 4000), /^Flow b.spec.ts failed at step 2 of 2 \(Click Save\):\ntimeout$/)
  assert.equal(flowsFailText([{ ...fl[1], error: "e".repeat(9000) }], 4000).length, 4000, "checkOutputMax caps it")
})

test("flowFiles: only the flows the change touches; flowsOnlyTouched off runs all; a missing or escaping folder is none", () => {
  const wt = mkdtempSync(`${dir}/wt-`)
  mkdirSync(`${wt}/e2e/flows`, { recursive: true })
  writeFileSync(`${wt}/e2e/flows/login.spec.ts`, "test('login', async ({page}) => { await page.goto('/'); /* LoginForm */ })")
  writeFileSync(`${wt}/e2e/flows/cart.spec.ts`, "test('cart', async () => {})")
  writeFileSync(`${wt}/e2e/flows/helper.ts`, "export {}")
  assert.deepEqual(flowFiles(wt, "e2e/flows"), ["e2e/flows/cart.spec.ts", "e2e/flows/login.spec.ts"])
  assert.deepEqual(flowFiles(wt, "e2e/flows", ["src/LoginForm.tsx"]), ["e2e/flows/login.spec.ts"], "a flow that names a changed file")
  assert.deepEqual(flowFiles(wt, "e2e/flows", ["e2e/flows/cart.spec.ts"]), ["e2e/flows/cart.spec.ts"], "a changed flow")
  assert.deepEqual(flowFiles(wt, "e2e/flows", ["src/index.ts", "README.md"]), [], "generic or short names match nothing")
  assert.deepEqual(flowFiles(wt, "nope"), [])
  assert.deepEqual(flowFiles(wt, "../x"), [])
  assert.deepEqual(flowFiles(wt, "/etc"), [])
})

const report = (status: string, extra: object = {}) => JSON.stringify({ suites: [{ suites: [{ specs: [{ tests: [{ results: [{ status, ...extra }] }] }] }] }] })

test("parseReport: pass, a failing step with error and screenshot, and unreadable output", () => {
  assert.equal(parseReport("a.spec.ts", report("passed")).ok, true)
  const bad = parseReport(
    "e2e/flows/a.spec.ts",
    report("failed", {
      error: { message: "\u001b[31mexpected visible\u001b[39m" },
      steps: [{ title: "Before Hooks" }, { title: "page.goto" }, { title: "locator.click", error: {} }, { title: "After Hooks" }],
      attachments: [
        { contentType: "text/plain", path: "/x.txt" },
        { contentType: "image/png", path: "/shots/a.png" },
      ],
    }),
  )
  assert.deepEqual([bad.ok, bad.steps, bad.failedAt, bad.error, bad.shot], [false, ["page.goto", "locator.click"], 1, "expected visible", "/shots/a.png"])
  assert.equal(parseReport("a", "not json").ok, false)
  assert.equal(parseReport("a", JSON.stringify({ suites: [] })).error, "no test found in this file")
  assert.equal(parseReport("a", report("failed", { error: { message: "z".repeat(9000) } }), 4000).error.length, 4000)
})

test("runFlows: no Playwright in the project is unavailable, not a failure, and nothing is spawned", async () => {
  const wt = mkdtempSync(`${dir}/nopw-`)
  let spawned = 0
  const out = await runFlows({
    wt,
    files: ["e2e/a.spec.ts"],
    url: "http://localhost:4000",
    env: {},
    timeoutS: 30,
    outMax: 4000,
    run: async () => {
      spawned++
      return { ok: true, out: "" }
    },
  })
  assert.equal(spawned, 0)
  assert.deepEqual(
    out.map((f) => [f.ok, f.unavailable]),
    [[false, true]],
  )
  assert.match(flowsLine(out), /0 passed, 0 failed, 1 could not run/)
})

test("playwrightRunner: the project's own package manager, picked by lockfile", () => {
  const wt = mkdtempSync(`${dir}/pm-`)
  assert.deepEqual(playwrightRunner(wt), ["npx", ["--no-install", "playwright"]])
  writeFileSync(`${wt}/pnpm-lock.yaml`, "")
  assert.deepEqual(playwrightRunner(wt), ["pnpm", ["exec", "playwright"]])
})

test("runFlows: argument arrays, the app address in the environment, a run with no report is unavailable with the output", async () => {
  mkdirSync(`${dir}/node_modules/.bin`, { recursive: true })
  writeFileSync(`${dir}/node_modules/.bin/playwright`, "")
  const calls: { cmd: string; args: string[]; env: NodeJS.ProcessEnv }[] = []
  const out = await runFlows({
    wt: dir,
    files: ["e2e/flows/a.spec.ts"],
    url: "http://localhost:4000",
    env: {},
    timeoutS: 30,
    outMax: 4000,
    run: async (cmd, args, o) => {
      calls.push({ cmd, args, env: o.env })
      return { ok: false, out: "browserType.launch: Executable doesn't exist" }
    },
  })
  assert.equal(calls[0].cmd, "npx")
  assert.deepEqual(calls[0].args.slice(0, 4), ["--no-install", "playwright", "test", "e2e/flows/a.spec.ts"])
  const shots = calls[0].args.find((a) => a.startsWith("--output="))?.slice(9) ?? ""
  assert.ok(shots && !shots.startsWith(dir), "failure screenshots go outside the worktree, so stageWork never commits them")
  assert.equal(calls[0].env.DOBBY_APP_URL, "http://localhost:4000")
  assert.equal(calls[0].env.PLAYWRIGHT_BASE_URL, "http://localhost:4000")
  assert.equal(out[0].ok, false)
  assert.equal(out[0].unavailable, true)
  assert.match(out[0].error, /Executable doesn't exist/)
})

test("flowReport: collapsed block, marked step, fenced error, screenshot only as a link when it is a URL, 5 at most", () => {
  const f = { file: "e2e/flows/save.spec.ts", ok: false, steps: ["Go to /", "Click `Save`"], failedAt: 1, error: "Timeout 30000ms exceeded", shot: "/tmp/shot.png" }
  const r = flowReport([f], false)
  assert.match(r, /^<details><summary>Flow failed: save.spec.ts \(step 2 of 2\)<\/summary>/)
  assert.match(r, /1\. Go to \/\n2\. ✗ Click 'Save'/)
  assert.match(r, /```\nTimeout 30000ms exceeded\n```/)
  assert.match(r, /<\/details>\n\nScreenshot: \/tmp\/shot\.png$/)
  assert.doesNotMatch(r, /!\[/, "a local path is never an image")
  assert.match(flowReport([{ ...f, shot: "https://example.com/a.png" }], false), /!\[Screenshot: save.spec.ts at step 2\]\(https:\/\/example.com\/a.png\)/)
  assert.match(flowReport([f], true), /\(step 2 of 2\) \(observe: did not block\)<\/summary>/)
  const many = flowReport(
    Array.from({ length: 7 }, () => f),
    false,
  )
  assert.equal(many.match(/<details>/g)?.length, 5)
  assert.match(many, /\+2 more$/)
  assert.equal(flowReport([], false), "")
})

test("settings: defaults, config, then the project's own lines; appStart empty means off", () => {
  assert.equal(APP_DEFAULTS.start, "")
  assert.deepEqual(
    [APP_DEFAULTS.url, APP_DEFAULTS.waitSeconds, APP_DEFAULTS.flowsDir, APP_DEFAULTS.flowTimeoutSeconds, APP_DEFAULTS.onlyTouched, APP_DEFAULTS.askBuilder, APP_DEFAULTS.sendShot, APP_DEFAULTS.outMax],
    ["http://localhost:3000", 60, "e2e/flows", 30, true, "ui-tickets", false, 4000],
  )
  const c = { appStart: "npm run dev", appWaitSeconds: 90, appEnv: { A: "1", B: "2" } }
  assert.equal(appCfgFor(undefined, c).start, "npm run dev")
  const mine = projectApp({ appStart: "pnpm dev", appUrl: "http://localhost:5173", appWaitSeconds: "20", flowsOnlyTouched: "false", askBuilderForFlow: "off", appEnv_B: "9", checkOutputMax: "10" })
  const eff = appCfgFor(mine, c)
  assert.deepEqual(
    [eff.start, eff.url, eff.waitSeconds, eff.onlyTouched, eff.askBuilder, eff.outMax],
    ["pnpm dev", "http://localhost:5173", 20, false, "off", 4000],
    "a value the schema refuses (checkOutputMax 10) is dropped",
  )
  assert.deepEqual(eff.env, { A: "1", B: "9" })
  assert.equal(projectApp({ appUrl: "http://example.com" }), undefined, "only localhost")
  assert.equal(projectApp({ unrelated: "x" }), undefined)
})

test("flowsAsk: the builder is asked for a flow only with an app, on a UI ticket (ui-tickets) and with the gate on", () => {
  const on = { ...APP_DEFAULTS, start: "npm run dev" }
  assert.match(flowsAsk(on, { ui: true, on: true }), /e2e\/flows/)
  assert.equal(flowsAsk(on, { ui: false, on: true }), "")
  assert.match(flowsAsk({ ...on, askBuilder: "all" }, { ui: false, on: true }), /CLICK-THROUGH FLOW/)
  assert.equal(flowsAsk({ ...on, askBuilder: "off" }, { ui: true, on: true }), "")
  assert.equal(flowsAsk(on, { ui: true, on: false }), "")
  assert.equal(flowsAsk(APP_DEFAULTS, { ui: true, on: true }), "", "no appStart: off")
})

test("observe never blocks, enforce does; the stamp shows app and flows and an excused gate once", () => {
  const db = open(":memory:")
  const c = { gate: "app", subject: "ticket:1", blocked: true, reason: "the app crashed on start" }
  assert.equal(gate(db, { ...c, mode: "observe" }, GATE_DEFAULTS), false)
  assert.equal(gate(db, { ...c, mode: "enforce" }, GATE_DEFAULTS), true)
  assert.equal(gate(db, { ...c, mode: "enforce" }, GATE_DEFAULTS), true)
  assert.equal(gate(db, { ...c, mode: "enforce", escape: "port is taken in CI only" }, GATE_DEFAULTS), false, "excused after escapeAfterBlocks blocks")
  assert.match(verifiedLine(db, "ticket:1", { tests: "pass", app: "fail", flows: "skipped" }), / app=excused\(port is taken in CI only\) flows=skipped verify=none$/)
  assert.match(verifiedLine(db, "ticket:2", { app: "pass", flows: "fail" }), / device=none app=pass flows=fail verify=none$/)
})

// #1776: builderVerify
test("builderVerify: off by default, on from the config or the project's own line", () => {
  assert.equal(APP_DEFAULTS.builderVerify, "off")
  assert.equal(appCfgFor(undefined, {}).builderVerify, "off")
  assert.equal(appCfgFor(undefined, { builderVerify: "on" }).builderVerify, "on")
  assert.equal(appCfgFor(projectApp({ builderVerify: "on" }), {}).builderVerify, "on")
  assert.equal(appCfgFor(projectApp({ builderVerify: "off" }), { builderVerify: "on" }).builderVerify, "off", "the project wins")
  assert.equal(projectApp({ builderVerify: "maybe" }), undefined, "a value the schema refuses is dropped")
})

test("builderVerify: the instruction names the skill, the browser tool, the helper and the closing line; the MCP config is headless with the empty HOME", () => {
  const ask = verifyAsk("http://localhost:3000", "node /x/bin/verify-app.mjs")
  assert.match(ask, /\.claude\/skills\/verify\/SKILL\.md/)
  assert.match(ask, /mcp__playwright/)
  assert.match(ask, /node \/x\/bin\/verify-app\.mjs <command>/)
  assert.match(ask, /Verify: pass/)
  const cfg = JSON.parse(verifyMcp("/empty", "1.2.3")).mcpServers.playwright
  assert.deepEqual(cfg.args, ["--yes", "@playwright/mcp@1.2.3", "--headless", "--isolated"])
  assert.equal(cfg.env.HOME, "/empty")
})

test("builderVerify: the builder's closing line is parsed (the last one wins) and the chat line is one safe line of at most 200 characters", () => {
  assert.deepEqual(parseVerify("done\nVerify: pass - opened /cart, saw 1 item"), { status: "pass", what: "opened /cart, saw 1 item" })
  assert.deepEqual(parseVerify("Verify: pass - a\nVerify: fail - cart empty"), { status: "fail", what: "cart empty" })
  assert.equal(parseVerify("no closing line"), undefined)
  assert.equal(verifyLine({ status: "pass", what: "opened the cart" }), "👀 Builder verify passed: opened the cart")
  assert.equal(verifyLine({ status: "fail", what: "" }), "👀 Builder verify failed: no details given")
  const line = verifyLine({ status: "fail", what: "a\nb [click](http://evil) @everyone <@123> `x`" + "z".repeat(300) })
  assert.ok(!line.includes("\n") && line.includes("a; b"))
  assert.ok(!/\[|\]|<|(?<!^)@(?!\u200b)/.test(line.slice(2)), "no link, mention or markdown syntax")
  assert.ok(line.length <= "👀 Builder verify failed: ".length + 200)
  assert.match(VERIFY_SKIP.skill, /^👀 Builder verify skipped: this project has no verify skill yet/)
  for (const s of Object.values(VERIFY_SKIP)) assert.ok(!/sandboxSteps|localhost|\.md\b/.test(s), `plain words, no setting name or path: ${s}`)
})

test("verify-app appEnv: no Claude login and no secret-like variable; HOME is the empty folder", async () => {
  const { appEnv } = await import("../bin/verify-app.mjs")
  const env = appEnv(
    {
      PATH: "/bin",
      PORT: "3000",
      CLAUDE_CODE_OAUTH_TOKEN: "a",
      GH_TOKEN: "b",
      DISCORD_BOT_TOKEN: "c",
      AWS_ACCESS_KEY_ID: "d",
      DOBBY_SECRETS: "/s",
      MY_API_KEY: "e",
      DB_PASSWORD: "f",
      HOME: "/Users/x",
    },
    "/empty",
  )
  assert.deepEqual(env, { PATH: "/bin", PORT: "3000", HOME: "/empty", USERPROFILE: "/empty" })
})

// #2033: the app is up while the Tester runs, its URL is in the prompt, and it is stopped afterwards.
test("withTesterApp: app up during the Tester, URL and widths in the prompt, app stopped after", async () => {
  const { withTesterApp, qaUrl } = await import("../src/appcheck.ts")
  const { checkPrompt } = await import("../src/graphs/ticket.ts")
  const p = await port(),
    url = `http://localhost:${p}`,
    said: string[] = []
  const ac = appCfgFor({ start: server(p), url, waitSeconds: 20, qaPath: "/home" })
  let during = "",
    prompt = ""
  await withTesterApp(
    {
      ac,
      doneWhen: "screenshot the page",
      widths: [390, 1280],
      app: { ...base, cmd: ac.start, url, waitMs: 20_000 },
      say: async (l) => {
        said.push(l)
      },
    },
    async (app) => {
      during = await (await fetch(url)).text()
      prompt = checkPrompt("role", { title: "t", doneWhen: "screenshot the page", verify: "v", baseNote: "", summary: "s", diff: "d", app })
    },
  )
  assert.equal(during, "ok")
  assert.match(prompt, new RegExp(`DONE WHEN: screenshot the page\nAPP: Dobby started the app for you at ${url}/home\\. Screenshot that page at each width: 390, 1280\\.\nBUILDER SAYS: s`))
  assert.equal(
    await fetch(url, { signal: AbortSignal.timeout(1000) }).then(
      () => true,
      () => false,
    ),
    false,
    "the app is stopped afterwards",
  )
  assert.equal(said.length, 2)
  assert.equal(qaUrl("http://x:1/", "a\nqaPath: sale\nb", "/home"), "http://x:1/sale", "done-when line wins; one slash")
  assert.equal(qaUrl("http://x:1", null), "http://x:1/")
})

test("withTesterApp: an app that does not start still runs the Tester once, with the could-not-start line", async () => {
  const { withTesterApp } = await import("../src/appcheck.ts")
  const url = `http://localhost:${await port()}`,
    said: string[] = [],
    seen: string[] = []
  await withTesterApp(
    {
      ac: appCfgFor({ start: "sleep 30", url, waitSeconds: 1 }),
      doneWhen: null,
      widths: [390],
      app: { ...base, cmd: "sleep 30", url, waitMs: 300 },
      say: async (l) => {
        said.push(l)
      },
    },
    async (app) => {
      seen.push(app)
    },
  )
  assert.equal(seen.length, 1)
  assert.match(seen[0], /^Dobby could not start the app \(.* did not answer in 1s\)\. Judge from the Builder's pasted proof\.$/)
  assert.match(said[0], /^App did not start for the Tester: /)
})

test("checkPrompt: no app line without an app (prompt unchanged)", async () => {
  const { checkPrompt } = await import("../src/graphs/ticket.ts")
  assert.ok(!checkPrompt("role", { title: "t", doneWhen: "d", verify: "v", baseNote: "", summary: "s", diff: "x" }).includes("APP:"))
})
