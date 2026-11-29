// CLI and MCP say the same: the help text, the CLI's commands and the MCP forms come from one registry (src/commands.ts + src/actions.ts), and a command added
// to one side and not the other fails here. Offline: in-memory DB, the SDK's in-memory transport, a fake `dobby` child.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-commands-`)
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/secrets.env`
process.env.DOBBY_CONFIG = `${dir}/config.json`
process.env.JEV_API_KEY = ""
mkdirSync(`${dir}/projects`, { recursive: true })
writeFileSync(`${dir}/config.json`, JSON.stringify({ paths: { projects: `${dir}/projects` } }))

const { Client, InMemoryTransport } = await import("@modelcontextprotocol/client")
const { open } = await import("../src/db.ts")
const { createDobbyServer } = await import("../src/mcp.ts")
const { actions, applyAgentCmd, commandTable, needsYes, real } = await import("../src/actions.ts")
const { HELP, rowHeads } = await import("../src/commands.ts")
const { commandHelp, helpText } = await import("../src/view.ts")
type Deps = typeof real

const root = new URL("../", import.meta.url)
const read = (f: string) => readFileSync(new URL(f, root), "utf8")
const cliSrc = read("src/cli.ts")
/** Every `case "a": case "b":` of the CLI's switch, plus the commands it answers before the switch. */
const handled = new Set([...[...cliSrc.matchAll(/^\s+((?:case "[\w-]+":\s*)+)/gm)].flatMap((m) => [...m[1].matchAll(/"([\w-]+)"/g)].map((x) => x[1])), "docs", "mcp", "help", "--version"])
/** Commands with no row of their own in dobby help: the listener's internals, help itself, and sizes, slack and telegram (the size, add and discord rows name them). */
const HIDDEN = new Set(["do", "usage-sample", "help", "sizes", "slack", "telegram"])

function setup(o: { elicit?: "accept" | "decline" | "off" } = {}) {
  const db = open(":memory:")
  const calls = { cli: [] as { args: string[]; background?: boolean }[], inbox: [] as { text: string; buttons: { text: string; data: string }[] }[] }
  const deps: Deps = {
    ...real,
    cli: async (args, opts) => (calls.cli.push({ args, background: opts?.background }), { ok: true, out: `ran ${args.join(" ")}` }),
    inbox: async (text, buttons) => void calls.inbox.push({ text, buttons: buttons as { text: string; data: string }[] }),
  }
  const server = createDobbyServer(db, deps, Buffer.alloc(32, 7), false)
  const [ct, st] = InMemoryTransport.createLinkedPair()
  const el = o.elicit ?? "off"
  const client = new Client({ name: "t", version: "0" }, { capabilities: el === "off" ? {} : { elicitation: { form: {} } } } as never)
  if (el !== "off") client.setRequestHandler("elicitation/create", async () => (el === "accept" ? { action: "accept", content: { confirm: true } } : { action: "decline" }))
  const ready = Promise.all([server.connect(st), client.connect(ct)])
  const call = async (name: string, args: Record<string, unknown>) => {
    await ready
    return client.callTool({ name, arguments: args })
  }
  const text = (r: Awaited<ReturnType<typeof call>>) => (r.content as { text: string }[])[0]?.text ?? ""
  return { db, deps, calls, client, ready, call, text }
}

test("dobby help is the registry's text, unchanged: the short and the full list match the saved copies", () => {
  assert.equal(`${helpText(false)}\n`, read("tests/fixtures/help.txt"))
  assert.equal(`${helpText(true)}\n`, read("tests/fixtures/help-all.txt"))
  assert.match(commandHelp("nope"), /^No help for nope\. Run dobby help --all\.$/)
  assert.match(commandHelp("trace"), /^trace <id \| owner\/repo#n> \[--follow\]/)
})

test("every command the CLI handles has an MCP form, and every MCP form is a command the CLI handles", () => {
  const forms = new Set(actions.flatMap((a) => [a.cli, ...(a.also ?? [])]))
  for (const c of handled) assert.ok(forms.has(c), `dobby ${c} has no MCP form: add it to the actions in src/actions.ts`)
  for (const c of forms) assert.ok(handled.has(c) || ["-v", "version"].includes(c), `the MCP form of dobby ${c} names a command the CLI does not have`)
  assert.equal(new Set(actions.map((a) => `${a.mcp.tool}/${a.mcp.op}`)).size, actions.length, "two actions share one tool and op")
})

test("every command is in dobby help, and every row of dobby help names a command that exists", () => {
  const forms = new Set(actions.flatMap((a) => [a.cli, ...(a.also ?? [])]))
  for (const a of actions) if (!HIDDEN.has(a.cli)) assert.ok(!commandHelp(a.cli).startsWith("No help for"), `dobby ${a.cli} is in the CLI but not in dobby help (src/commands.ts)`)
  for (const l of HELP) {
    const h = rowHeads(l)[0]
    if (h) assert.ok(forms.has(h), `help row "${h}" has no MCP form`)
  }
})

test("a command's inputs: every word its help row asks for (<id>, <project>, [days], <size>) is an input of its MCP tool", async () => {
  const s = setup()
  await s.ready
  const { tools } = await s.client.listTools()
  const props = (n: string) => Object.keys((tools.find((t) => t.name === n)?.inputSchema as { properties: Record<string, unknown> }).properties)
  const WANT: Record<string, RegExp> = { id: /<id>|<ticket>|<finding id>/, project: /<project>|\[project\]/, days: /\[days\]/, size: /<size>/ }
  for (const a of actions) {
    const row = commandHelp(a.cli).split("\n")[0]
    if (row.startsWith("No help") || a.terminal) continue
    for (const [key, re] of Object.entries(WANT))
      if (re.test(row.split(/ {2,}/)[0]) && !a.via) assert.ok(props(a.mcp.tool).includes(key), `dobby ${a.cli} takes ${key}, but ${a.mcp.tool} has no ${key} input`)
    if (a.via) assert.ok(props(a.mcp.tool).includes("args"), `${a.mcp.tool} has no args input for dobby ${a.cli}`)
  }
})

test("commands that only run in a terminal answer with the reason as a TERMINAL_ONLY error", async () => {
  const s = setup()
  const terminal = actions.filter((a) => a.terminal)
  assert.deepEqual(terminal.map((a) => a.cli).sort(), ["dashboard", "do", "init", "listen", "mcp", "secrets", "start", "telemetry-serve"])
  for (const a of terminal) {
    assert.ok(a.terminal!.length < 70, `${a.cli}: reason is ${a.terminal!.length} characters`)
    const r = await s.call("dobby_read", { view: a.mcp.op })
    ;(assert.equal(r.isError, true, a.cli), assert.equal(s.text(r), `TERMINAL_ONLY: \`dobby ${a.cli}\` runs only in a terminal: ${a.terminal}. Run it there.`))
  }
  assert.equal(s.calls.cli.length, 0)
})

test("a read runs the CLI command with the call's words; a word that makes it a change is refused", async () => {
  const s = setup()
  const r = await s.call("dobby_read", { view: "usage", days: 3 })
  ;(assert.equal(s.text(r), "ran usage 3"), assert.deepEqual(s.calls.cli, [{ args: ["usage", "3"], background: undefined }]))
  assert.equal(s.text(await s.call("dobby_read", { view: "rules", project: "acme/shop" })), "ran rules acme/shop")
  for (const [view, args] of [
    ["config", ["set", "a", "b"]],
    ["rules", ["acme/shop", "rm", "1"]],
    ["trace", ["12", "--follow"]],
    ["experiment", ["stop", "x"]],
    ["experiment", ["oracle"]],
    ["experiment", ["size-signals"]],
    ["experiment", ["add", "{}"]],
    ["role", ["save", "x"]],
    ["tools", ["on", "x"]],
    ["api", ["balance", "5"]],
    ["goals", ["import", "acme"]],
    ["goals", ["acme", "x"]],
    ["config", ["unset", "a"]],
  ] as const) {
    const bad = await s.call("dobby_read", { view, args: [...args] })
    ;(assert.equal(bad.isError, true, view), assert.match(s.text(bad), /not a read|changes things/))
  }
  ;(assert.equal(s.text(await s.call("dobby_read", { view: "experiment", args: ["list"] })), "ran experiment list"),
    assert.equal(s.text(await s.call("dobby_read", { view: "role", args: ["show", "pm"] })), "ran role show pm"))
  ;(assert.equal(s.calls.cli.length, 4), assert.equal(s.text(await s.call("dobby_read", { view: "version" })), JSON.parse(read("package.json")).version))
  assert.match(s.text(await s.call("dobby_read", { view: "help", args: ["--all"] })), /Advanced/)
})

test("a ticket or setting change an agent asks for waits in the inbox; the owner's tap runs it once, as written", async () => {
  const s = setup()
  const r = await s.call("dobby_ticket", { op: "size", id: 5, args: ["L"] })
  ;(assert.match(s.text(r), /^Sent to your inbox for a tap: dobby size\n  "5"\n  "L" starts only when you tap\.$/), assert.equal(s.calls.cli.length, 0))
  const card = s.calls.inbox[0]
  assert.match(card.text, /Needs you: run dobby size\n  "5"\n  "L"\nClaude asked over MCP; it runs only when you tap\./)
  ;(assert.equal(card.buttons.length, 1), assert.match(card.buttons[0].text, /^✅ Run dobby size$/))
  const key = card.buttons[0].data.replace("agentcmd ", "")
  ;(assert.equal(await applyAgentCmd(s.db, key, s.deps), "ran size 5 L"), assert.deepEqual(s.calls.cli, [{ args: ["size", "5", "L"], background: undefined }]))
  ;(assert.match(await applyAgentCmd(s.db, key, s.deps), /already run or is gone/), assert.equal(s.calls.cli.length, 1))
  assert.equal((await s.call("dobby_pause", { op: "tools-set", args: ["off", "rtk"] })).structuredContent && s.calls.cli.length, 1) // pending too: still one run
  assert.equal(s.calls.inbox.length, 2)
  // a long command is shown whole, one quoted word per line: what the owner approves is what runs
  const long = "x".repeat(900),
    card2 = await s.call("dobby_ticket", { op: "size", id: 6, args: [long, "two words"] })
  assert.ok(s.text(card2).includes(`"${long}"`) && s.text(card2).includes('"two words"') && s.calls.inbox[2].text.includes(`"${long}"`))
  s.db.prepare("INSERT INTO kv VALUES ('agentcmd:abcdefabcdef', ?)").run(JSON.stringify({ name: "status", argv: [] }))
  assert.match(await applyAgentCmd(s.db, "abcdefabcdef", s.deps), /not a command Dobby can run/) // a read, or anything not stored by a call, never runs from a tap
})

test("a build, review or setup change asks the owner first: yes runs it, no or no client never does", async () => {
  const yes = setup({ elicit: "accept" })
  await yes.call("dobby_decide", { op: "run", id: 12 })
  assert.deepEqual(yes.calls.cli, [{ args: ["run", "12"], background: true }]) // a build can take an hour: it starts and the call returns
  const no = setup({ elicit: "decline" })
  ;(assert.match(no.text(await no.call("dobby_decide", { op: "review", args: ["acme/shop", "7"] })), /Not done: the owner said no/), assert.equal(no.calls.cli.length, 0))
  const headless = setup()
  const r = await headless.call("dobby_decide", { op: "migrate", args: ["--dry-run"] })
  ;(assert.match(headless.text(r), /Sent to your inbox for a tap/), assert.equal(headless.calls.cli.length, 0))
  assert.match(headless.calls.inbox[0].buttons[0].data, /^agentcmd [0-9a-f]{12}$/)
  assert.equal(await applyAgentCmd(headless.db, headless.calls.inbox[0].buttons[0].data.slice(9), headless.deps), "ran migrate --dry-run")
})

test("a command too long for the owner's card to show whole is refused before anything is stashed or sent", async () => {
  const s = setup({ elicit: "accept" }),
    words = ["a", "b", "c"].map((c) => c.repeat(900)).concat("--allow-protected")
  for (const [tool, op] of [
    ["dobby_decide", "experiment-set"],
    ["dobby_ticket", "size"],
  ]) {
    const r = await s.call(tool, { op, args: words })
    ;(assert.equal(r.isError, true, op), assert.match(s.text(r), /more than the 1800 the owner's card can show/))
  }
  ;(assert.equal(s.calls.inbox.length, 0), assert.equal(s.calls.cli.length, 0))
  assert.equal((s.db.prepare("SELECT count(*) n FROM kv WHERE k LIKE 'agentcmd:%'").get() as { n: number }).n, 0)
})

test("a command that fails says so as a tool error", async () => {
  const s = setup({ elicit: "accept" })
  s.deps.cli = async () => ({ ok: false, out: "No ticket #9." })
  const r = await s.call("dobby_decide", { op: "run", id: 9 })
  ;(assert.equal(r.isError, true), assert.match(s.text(r), /No ticket #9/))
})

test("docs/manual/mcp.md lists every command once with its MCP form and whether it needs the owner's yes", () => {
  const md = read("docs/manual/mcp.md")
  const rows = commandTable()
  assert.equal(new Set(rows.map((r) => r.cli)).size, rows.length)
  for (const r of rows) assert.ok(md.includes(`| \`${r.cli}\``), `mcp.md has no row for dobby ${r.cli}`)
  ;(assert.match(md, /\| Command \| MCP \| Needs your yes \|/), assert.match(md, /Terminal only: it is this MCP server \| no \|/))
  ;(assert.ok(needsYes(actions.find((a) => a.name === "merge")!)), assert.ok(!needsYes(actions.find((a) => a.name === "status")!)))
  for (const a of actions) if (a.mcp.tool === "dobby_decide") assert.ok(needsYes(a), `${a.name} is a decision but does not need the owner's yes`)
})
