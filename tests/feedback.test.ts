// dobby feedback end to end: a fake `gh` first on PATH records every call, so what would be posted is checked without the network.
// Covers the scrub, "no posts nothing", "yes posts once", a similar open issue offering a +1, no gh printing the link, the list, and the MCP op going through the owner's ask.
import assert from "node:assert/strict"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { test } from "node:test"

const dir = mkdtempSync(`${tmpdir()}/dobby-feedback-`)
const bin = `${dir}/bin`
mkdirSync(bin, { recursive: true })
process.env.DOBBY_DIR = dir
process.env.DOBBY_SECRETS = `${dir}/secrets.env`
process.env.DOBBY_CONFIG = `${dir}/config.json`
process.env.JEV_API_KEY = ""
process.env.PATH = `${bin}:${process.env.PATH}`
process.env.FAKE_GH_LOG = `${dir}/gh.log`
mkdirSync(`${dir}/projects`, { recursive: true })
writeFileSync(`${dir}/config.json`, JSON.stringify({ paths: { projects: `${dir}/projects` }, github: { owner: "janedoe", accounts: [] } }))
// The fake gh: logs its arguments as one JSON line. FAKE_GH_MODE: ok (default), dup (the search finds issue 7), nologin (every call fails).
writeFileSync(
  `${bin}/gh`,
  `#!/usr/bin/env node
const a = process.argv.slice(2), repo = a[a.indexOf("--repo") + 1]
require("fs").appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify(a) + "\\n")
const mode = process.env.FAKE_GH_MODE || "ok"
if (mode === "nologin") { console.error("To get started with GitHub CLI, please run: gh auth login"); process.exit(4) }
if (a[0] === "issue" && a[1] === "list") console.log(mode === "dup" || mode === "nocomment" ? JSON.stringify([{ number: 7, title: "Dobby tick crashes on start", url: "https://github.com/" + repo + "/issues/7" }]) : "[]")
if (a[0] === "issue" && a[1] === "create" && mode !== "nourl") console.log("https://github.com/" + repo + "/issues/42")
if (a[0] === "issue" && a[1] === "comment" && mode === "nocomment") { console.error("HTTP 403"); process.exit(1) }
if (a[0] === "issue" && a[1] === "comment") console.log("https://github.com/" + repo + "/issues/" + a[2] + "#issuecomment-1")
if (a[0] === "api" && mode === "nodiscussions") { console.error("Discussions are disabled"); process.exit(1) }
if (a[0] === "api") console.log(a.some((x) => x.startsWith("query=query")) ? JSON.stringify({ data: { repository: { id: "R1", discussionCategories: { nodes: [{ id: "C1", name: "General" }, { id: "C2", name: "Ideas" }] } } } }) : JSON.stringify({ data: { createDiscussion: { discussion: { url: "https://github.com/x/y/discussions/9" } } } }))
`,
)
chmodSync(`${bin}/gh`, 0o755)

const F = await import("../src/feedback.ts")
const { open } = await import("../src/db.ts")
const { config, setConfig } = await import("../src/config.ts")
const { Client, InMemoryTransport } = await import("@modelcontextprotocol/client")
const { createDobbyServer } = await import("../src/mcp.ts")
const { real } = await import("../src/actions.ts")

const calls = () => {
  try {
    return readFileSync(process.env.FAKE_GH_LOG!, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as string[])
  } catch {
    return []
  }
}
const creates = () => calls().filter((c) => c[0] === "issue" && c[1] === "create")
const reset = (mode = "ok", feedback: Record<string, unknown> = {}) => {
  writeFileSync(process.env.FAKE_GH_LOG!, "")
  process.env.FAKE_GH_MODE = mode
  setConfig({ ...config(), feedback })
}
const secret = "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"
const words = `The tick crashed in ${homedir()}/work/janedoe-shop. Mail jane@example.com, token ${secret}, owner janedoe`
/** A terminal: the answers the user types, in order; every line Dobby prints is kept. */
const io = (answers: string[], tty = true) => {
  const out: string[] = [],
    asked: string[] = []
  return { out, asked, io: { tty, out: (l: string) => out.push(l), ask: async (q: string) => (asked.push(q), answers.shift() ?? "") } }
}
const db = open(":memory:")
db.prepare("INSERT INTO runs (at, project, kind, ok, reason) VALUES (?, ?, ?, 0, ?)").run("2026-11-28T10:00:00Z", "shop", "build", `exit 1 in ${homedir()}/work`)
F.real.doctor = async () => "Ready to build and open PRs · merges on · deploy not set up" // the real one runs every machine check (slow, and not what this test is about)
const deps = F.real

test("scrub: home path to ~, email, token and the owner's name are gone, with markers in their place", () => {
  const s = F.scrub(words)
  for (const raw of [homedir(), "jane@example.com", secret, "janedoe"]) assert.ok(!s.includes(raw), `${raw} is still in: ${s}`)
  for (const m of ["~/work/<repo>-shop", "<email>", "<token>", "owner <repo>"]) assert.ok(s.includes(m), `${m} missing from: ${s}`)
  assert.equal(F.scrub("Dobby is broken", ["dobby"]), "Dobby is broken")
})

test("the draft shows the scrubbed words, version, OS and Node; a bug also gets the doctor summary and the last error", async () => {
  reset()
  const t = F.draftText(await F.buildDraft(db, "bug", words, deps))
  assert.match(t, /^Draft \(scrubbed, nothing sent yet\):\nTitle: /)
  assert.match(t, /Labels: bug\nRepo: dapplelight\/dobby/)
  ;(assert.match(t, /Dobby \d+\.\d+/), assert.match(t, /OS: \w+ /), assert.match(t, /Node: v\d+/))
  ;(assert.match(t, /Doctor: Ready to build and open PRs/), assert.match(t, /Last error: 2026-11-28T10:00:00Z build: exit 1 in ~\/work/))
  for (const raw of [homedir(), "jane@example.com", secret, "janedoe"]) assert.ok(!t.includes(raw))
  const idea = F.draftText(await F.buildDraft(db, "idea", "Add dark mode", deps))
  ;(assert.match(idea, /Labels: enhancement/), assert.ok(!/Doctor:|Last error:/.test(idea)))
})

test("answering no posts nothing; with no terminal and no --yes it posts nothing either, and does not even search", async () => {
  reset()
  const a = io(["n"])
  assert.equal(await F.feedbackCli(db, ["--bug", words], a.io, deps), 0)
  assert.equal(a.out.at(-1), "Nothing sent.")
  const b = io([], false)
  assert.equal(await F.feedbackCli(db, ["--bug", words], b.io, deps), 0)
  assert.match(b.out.at(-1)!, /^\nNothing sent\. Run again with --yes to post\.$/)
  ;(assert.deepEqual(
    calls().filter((c) => c[1] === "create" || c[1] === "comment"),
    [],
  ),
    assert.deepEqual(creates(), []))
  assert.equal(calls().length, 1, "only the one read-only search ran, for the first (terminal) run")
})

test("yes posts once, to feedback.repo, with the bug label and the scrubbed body", async () => {
  reset("ok", { repo: "acme/feedback" })
  const a = io(["y"])
  assert.equal(await F.feedbackCli(db, ["--bug", words], a.io, deps), 0)
  const [c, ...more] = creates()
  assert.equal(more.length, 0)
  ;(assert.equal(c[c.indexOf("--repo") + 1], "acme/feedback"), assert.equal(c[c.indexOf("--label") + 1], "bug"))
  const sent = JSON.stringify(c)
  for (const raw of [homedir(), "jane@example.com", secret, "janedoe"]) assert.ok(!sent.includes(raw), `${raw} was posted`)
  assert.equal(a.out.at(-1), "Posted: https://github.com/acme/feedback/issues/42")
  assert.match(a.asked.at(-1)!, /^Post this to acme\/feedback\? \[y\/N\] $/)
  reset()
  await F.feedbackCli(db, ["Add dark mode", "--yes"], io([]).io, deps)
  const i = creates()[0]
  ;(assert.equal(i[i.indexOf("--label") + 1], "enhancement"), assert.equal(i[i.indexOf("--repo") + 1], "dapplelight/dobby"))
})

test("a similar open issue offers a +1; yes comments, no moves on to a new issue", async () => {
  reset("dup")
  const a = io(["y"])
  await F.feedbackCli(db, ["--bug", "Dobby tick crashes on start"], a.io, deps)
  assert.equal(a.asked[0], 'Similar open issue: #7 "Dobby tick crashes on start". Add a +1 comment there instead? [Y/n] ')
  assert.deepEqual(
    calls().find((c) => c[1] === "comment"),
    ["issue", "comment", "7", "--repo", "dapplelight/dobby", "--body", "+1"],
  )
  ;(assert.deepEqual(creates(), []), assert.match(a.out.at(-1)!, /^Added \+1: https:\/\/github.com\/dapplelight\/dobby\/issues\/7#/))
  reset("dup")
  const b = io(["n", "y"])
  await F.feedbackCli(db, ["--bug", "Dobby tick crashes on start"], b.io, deps)
  ;(assert.equal(creates().length, 1),
    assert.deepEqual(
      calls().filter((c) => c[1] === "comment"),
      [],
    ))
  reset("dup")
  assert.equal(await F.similar(await F.buildDraft(db, "bug", "Something else entirely about colours", deps), deps), null)
})

test("no gh login: the prefilled link is printed instead, and the item is logged as 'link shown'", async () => {
  reset("nologin")
  const a = io(["y"])
  assert.equal(await F.feedbackCli(db, ["--bug", words], a.io, deps), 0)
  assert.match(a.out.at(-1)!, /^gh is not signed in \(or cannot post here\)\. Open this link to post it yourself:\nhttps:\/\/github\.com\/dapplelight\/dobby\/issues\/new\?labels=bug&title=/)
  assert.ok(!a.out.at(-1)!.includes("janedoe") && !a.out.at(-1)!.includes(secret))
  assert.match(F.listText(), /bug {2}The tick crashed in ~\/work\/<repo>-shop\. Mail <email>, token… {2}link shown$/m)
})

test("--list shows the sent items newest first, 60-character titles; text is required; feedback.enabled false turns it off", async () => {
  reset()
  await F.feedbackCli(db, ["A very long idea title that goes past sixty characters for sure, yes it does", "--yes"], io([]).io, deps)
  const l = io([])
  await F.feedbackCli(db, ["--list"], l.io, deps)
  const lines = l.out[0].split("\n")
  assert.match(lines[0], /^\d{4}-\d{2}-\d{2} {2}idea {2}A very long idea title that goes past sixty characters for… {2}https:\/\/github\.com\/dapplelight\/dobby\/issues\/42$/)
  assert.ok(lines.length > 3)
  const u = io([])
  ;(assert.equal(await F.feedbackCli(db, [], u.io, deps), 1), assert.equal(u.out[0], 'Usage: dobby feedback "what happened or what you want" [--bug|--idea]'))
  reset("ok", { enabled: false })
  const off = io([])
  assert.equal(await F.feedbackCli(db, ["Add dark mode", "--yes"], off.io, deps), 0)
  ;(assert.deepEqual(off.out, ["Feedback is off (feedback.enabled). Nothing sent."]), assert.deepEqual(calls(), []))
})

test("feedback.ideas = discussions: an idea goes to a Discussion in the Ideas category; a bug still goes to issues", async () => {
  reset("ok", { ideas: "discussions" })
  const a = io([])
  await F.feedbackCli(db, ["Add dark mode", "--yes"], a.io, deps)
  assert.equal(a.out.at(-1), "Posted: https://github.com/x/y/discussions/9")
  ;(assert.ok(
    calls().some((c) => c.includes("c=C2")),
    "the Ideas category was picked",
  ),
    assert.deepEqual(creates(), []))
  await F.feedbackCli(db, ["--bug", "It broke", "--yes"], io([]).io, deps)
  assert.equal(creates().length, 1)
})

test("a very long draft still gives a link under 7000 characters, cut at the end of the body, with the title and label intact", async () => {
  reset()
  const x = await F.buildDraft(db, "idea", `Add dark mode\n${"word ".repeat(3000)}`, deps)
  const link = F.prefilledLink(x)
  ;(assert.ok(link.length < 7000, `${link.length} characters`), assert.match(link, /^https:\/\/github\.com\/dapplelight\/dobby\/issues\/new\?labels=enhancement&title=Add%20dark%20mode&body=/))
  assert.match(F.prefilledLink({ ...x, discussion: true, labels: [] }), /^https:\/\/github\.com\/dapplelight\/dobby\/discussions\/new\?category=ideas&title=/)
})

test("a +1 that gh refuses shows the open issue's link instead of failing", async () => {
  reset("nocomment")
  const a = io(["y"])
  await F.feedbackCli(db, ["--bug", "Dobby tick crashes on start"], a.io, deps)
  ;(assert.match(a.out.at(-1)!, /^gh is not signed in \(or cannot post here\)\. Open this link to post it yourself:\nhttps:\/\/github\.com\/dapplelight\/dobby\/issues\/7$/),
    assert.deepEqual(creates(), []))
})

test("gh created the issue but printed no link: it says so and never offers the link (that would post it twice)", async () => {
  reset("nourl")
  const r = await F.post(await F.buildDraft(db, "idea", "Add dark mode", deps), deps)
  ;(assert.match(r.text, /^Posted, but gh printed no link\. Check dapplelight\/dobby before sending it again\./), assert.equal(r.link, undefined))
})

test("Discussions that cannot be reached give the Discussions link, and an issue-ideas setting never touches them", async () => {
  reset("nodiscussions", { ideas: "discussions" })
  const r = await F.post(await F.buildDraft(db, "idea", "Add dark mode", deps), deps)
  ;(assert.match(r.text, /discussions\/new\?category=ideas&title=Add%20dark%20mode/), assert.deepEqual(creates(), []))
})

test("a feedback log that cannot be written does not hide a post that went out", async () => {
  reset()
  const f = `${process.env.DOBBY_DIR}/feedback.jsonl`
  ;(renameSync(f, `${f}.keep`), mkdirSync(f)) // a folder where the log file should be: every append fails
  try {
    const r = await F.post(await F.buildDraft(db, "idea", "Add dark mode", deps), deps)
    ;(assert.match(r.text, /^Posted: https:\/\/github\.com\/dapplelight\/dobby\/issues\/42\n\(Dobby could not write its feedback log/), assert.equal(creates().length, 1))
  } finally {
    ;(rmSync(f, { recursive: true }), renameSync(`${f}.keep`, f))
  }
})

// ---- over MCP ----
function mcp(o: { elicit: "accept" | "decline" | "off" }) {
  const d = open(":memory:"),
    inbox: { text: string; buttons: { text: string; data: string }[]; plain?: boolean }[] = []
  const server = createDobbyServer(d, { ...real, inbox: async (text, buttons, _key, o) => void inbox.push({ text, buttons: buttons as never, plain: o?.plain }) }, Buffer.alloc(32, 7), false)
  const [ct, st] = InMemoryTransport.createLinkedPair()
  const asked: string[] = []
  const client = new Client({ name: "t", version: "0" }, { capabilities: o.elicit === "off" ? {} : { elicitation: { form: {} } } } as never)
  if (o.elicit !== "off")
    client.setRequestHandler(
      "elicitation/create",
      async (r: { params: { message: string } }) => (asked.push(r.params.message), o.elicit === "accept" ? { action: "accept", content: { confirm: true } } : { action: "decline" }),
    )
  const ready = Promise.all([server.connect(st), client.connect(ct)])
  const call = async (args: Record<string, unknown>) => {
    await ready
    const r = await client.callTool({ name: "dobby_ticket", arguments: { op: "feedback", ...args } })
    return (r.content as { text: string }[])[0]?.text ?? ""
  }
  return { d, inbox, asked, call }
}

test("MCP op feedback asks the owner with the whole scrubbed draft; yes posts once, no posts nothing", async () => {
  reset()
  const y = mcp({ elicit: "accept" })
  const t = await y.call({ text: words, args: ["--bug"] })
  assert.match(y.asked[0], /^Post this bug report to dapplelight\/dobby\? Dobby scrubbed it; read it first:\n\nDraft \(scrubbed, nothing sent yet\):\nTitle: /)
  for (const raw of [homedir(), "jane@example.com", secret, "janedoe"]) assert.ok(!y.asked[0].includes(raw))
  ;(assert.equal(creates().length, 1), assert.match(t, /^Posted: https:\/\/github.com\/dapplelight\/dobby\/issues\/42$/))
  reset()
  const n = mcp({ elicit: "decline" })
  assert.match(await n.call({ text: words }), /^Not done: the owner said no/)
  assert.deepEqual(creates(), [])
})

test("MCP op feedback: a client that cannot ask gets an inbox card with a Post button; nothing posts until the tap, and the tap posts once", async () => {
  reset()
  const s = mcp({ elicit: "off" })
  assert.equal(await s.call({ text: "Add dark mode" }), "Sent to your inbox for a tap. Nothing was done yet.")
  assert.deepEqual(creates(), [])
  assert.match(s.inbox[0].text, /^🟡 Needs you · Post feedback to dapplelight\/dobby\?\n\nDraft \(scrubbed/)
  assert.equal(s.inbox[0].buttons[0].text, "📮 Post")
  assert.equal(s.inbox[0].plain, true, "the draft card is posted as it is, never sent to a model for a summary")
  const key = s.inbox[0].buttons[0].data.replace("feedbackpost ", "")
  assert.equal(await F.applyFeedbackTap(s.d, key, deps), "Posted: https://github.com/dapplelight/dobby/issues/42")
  assert.equal(creates().length, 1)
  ;(assert.match(await F.applyFeedbackTap(s.d, key, deps), /already posted/), assert.equal(creates().length, 1))
})

test("MCP op feedback: a similar issue asks about a +1 first; yes comments and no new issue is made", async () => {
  reset("dup")
  const s = mcp({ elicit: "accept" })
  const t = await s.call({ text: "Dobby tick crashes on start", args: ["--bug"] })
  assert.equal(s.asked[0], 'Add a +1 to #7 "Dobby tick crashes on start" instead of a new issue?')
  ;(assert.match(t, /^Added \+1: /), assert.deepEqual(creates(), []))
})
