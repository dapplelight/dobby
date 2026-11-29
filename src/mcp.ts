// `dobby mcp`: the owner's Dobby as an MCP server on stdio (Signet's MCP kit over the official SDK). Five tools merged by class, plus job_status, docs and ticket logs as
// resources, two prompts. Nothing merges, deploys, cancels, declines or approves without a confirmed elicitation or the owner's own tap:
// dobby_decide asks first (confirm); a client that cannot be asked gets an inbox card with the existing buttons instead, never the action.
// stdout is the protocol: console.log goes to stderr while this runs.
import { isSize } from "./sizes.ts"
import { noteUse } from "./stats.ts"
import { randomBytes } from "node:crypto"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { z } from "zod"
import { confirm, createMcpServer, defineResource, definePrompt, defineTool, isConfirmPending, toolResult, type McpTool, type ToolContext } from "@dapplelight/signet-server/mcp"
import { serveStdio } from "@modelcontextprotocol/server/stdio"
import { open, type DB } from "./db.ts"
import { actions, decision, jobText, pausesAll, real, resumesHeld, ticketDiff, showText, type Action, type Args, type Deps, type Out } from "./actions.ts"
import { docsCommand, pages } from "./docs.ts"
import { saveProgress, savedLine, STAGES, STATUSES } from "./setup-progress.ts"
import { redact } from "./notify.ts"
import { limitsNow, limitsText, statusText } from "./view.ts"
import { needsMe } from "./dashboard.ts"
import { config } from "./config.ts"
import { ROOT, agentFiled, getTicket, short } from "./lib.ts"
import { CARD_HTML, CARD_MIME, CARD_URI, inboxCard, statusCard } from "./mcp-apps.ts"

const VERSION = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version

/** The command `dobby add mcp` runs, and the block for Claude Desktop's claude_desktop_config.json. */
export const claudeAddCommand = (bin: string) => ["claude", "mcp", "add", "--scope", "user", "dobby", "--", bin, "mcp"]
/** The HTTP transport command. `header` is the literal placeholder when printed; the real value only ever goes to the child process. */
export const claudeAddHttpCommand = (base: string, header = "Authorization: Bearer $DASHBOARD_TOKEN") => [
  "claude",
  "mcp",
  "add",
  "--scope",
  "user",
  "--transport",
  "http",
  "dobby",
  `${base.replace(/\/+$/, "")}/mcp`,
  "--header",
  header,
]
export const desktopConfig = (bin: string) => JSON.stringify({ mcpServers: { dobby: { command: bin, args: ["mcp"] } } }, null, 2)

export const INSTRUCTIONS = `Dobby works the owner's backlog on their own machine: it builds tickets into pull requests, reviews them, and waits for the owner before anything merges or goes live. These tools read and steer it.

Order of use:
1. dobby_read first. view "status" is the one-screen answer (what is building, shipped today, stuck, plan limits). "inbox" lists what waits for the owner (merges, deploys, questions, stuck tickets). "list" pages through open tickets, 10 at a time (pass nextCursor back as cursor). "show" and "cost" take a ticket id; "limits", "scoreboard", "receipt" and "pauses" take no id. "reviewers" (days, default 30) shows each review model's accuracy per project. Results are short; detail "full" adds more.
2. dobby_docs for how Dobby works: op "list" for the pages, "read" with a topic, "search" with a word. The same pages are also resources at dobby://docs/<topic>.
3. dobby_ticket to file work: op "add" (project, title, done_when optional) puts a ticket in the backlog. A ticket you add waits there until the owner queues it, like one that arrived by email; it never starts on its own. op "queue" with an id asks to start a ticket; for one you filed, the owner is asked yes or no in their client (a client that cannot ask gets an inbox card for a tap). Never retry a no. ops "answer" and "hint" (id, text), "edit" (id, title and/or done_when: new words for a ticket that is not shipped), "allow-round" (one more fix round on a PR) and "apply-finding" go to the owner's inbox with a button; nothing changes until they tap. "take-over" pauses a ticket for the owner. For user feedback, op "feedback" with their words in text (args ["--bug"] for a bug).
4. dobby_pause to stop or resume work: op "pause" or "resume" with a target (builders, reviews, merges, deploys, planning, planning project <name>, coach, notify, project <name>, ticket <id>, or all) and "for" like 30m or 2h. op "status" lists what is paused. Pausing all also kills the running builds, and resuming all, merges, deploys or a project releases held merges and deploys, so those ask first.
5. dobby_decide for the owner's calls: approve, decline, cancel, merge, retry (a ticket id) and deploy (a project). Every call first asks the owner a plain yes/no question in their client. If they say no, nothing happens. If the client cannot ask (a headless run), the item goes to the owner's inbox with a button and nothing is done until they tap it. Never retry a declined or inbox-sent call to get around the answer.
6. dobby_setup to set Dobby up: op "plan" shows what setup found and would ask, as JSON; fill in the answers with the owner, then op "apply" with the plan (it asks the owner first; values already set are kept).
7. job_status with a ticket id: where one running build is (stage, last step, share of its build cap used). Skills the team uses are resources at skill://<name>/SKILL.md.
8. dobby_setup_progress only while you set Dobby up for a user: read dobby_docs topic agent-setup first.

7. Every command in dobby help has a form here, by the same name: reads are dobby_read views, ticket edits dobby_ticket ops, settings dobby_pause ops, and anything that builds, spends the plan, posts or changes the setup is a dobby_decide op (the owner says yes first). Words the command takes go in args. Commands that only run in a terminal (listen, start, dashboard, mcp, init) answer with why.

Showing results to the owner:
- Lead with the answer in one line. Everyday words (tests, not verify; checks, not gate). No ids, JSON or stack traces unless asked.
- Name a ticket by what it does, with its id as a small tag after it, never alone.
- Cap lists at 5 and say how many more. Dobby's items come as three lines (the work, what happened, the one action): keep that shape.
- End with the one thing the owner should do next, if any.

Full logs and diffs are resources, not tool output: dobby://ticket/<id>/log and dobby://ticket/<id>/diff.
Dobby never runs a data migration or any command on production from here. Say what the tool said; do not claim a merge or deploy happened unless the result says it did.`

const MAX_CHARS = 80_000 // ~20k tokens, under the 25k-token cap
const clipText = (t: string) =>
  t.length > MAX_CHARS ? `${t.slice(0, MAX_CHARS)}\n\n[clipped: ${t.length - MAX_CHARS} more characters. Use a narrower view, or the dobby://ticket/<id>/log resource.]` : t
const safe = (t: string) => clipText(redact(t))

const Result = z.object({ ok: z.boolean(), text: z.string(), nextCursor: z.string().optional(), outcome: z.string().optional(), card: z.record(z.string(), z.unknown()).optional() })
const ok = (text: string, extra: { nextCursor?: string; outcome?: string; ok?: boolean; card?: Record<string, unknown> } = {}) => {
  const t = safe(text)
  return toolResult({
    content: [{ type: "text", text: t }],
    structuredContent: {
      ok: extra.ok ?? true,
      text: t,
      ...(extra.nextCursor ? { nextCursor: extra.nextCursor } : {}),
      ...(extra.outcome ? { outcome: extra.outcome } : {}),
      ...(extra.card ? { card: extra.card } : {}),
    },
  })
}
/** Does the client draw MCP Apps (it said so in its capabilities)? Only then does a result carry a card. */
const showsApps = (ctx: ToolContext) =>
  (ctx.confirmSupport.getClientCapabilities() as { extensions?: Record<string, { mimeTypes?: string[] }> } | undefined)?.extensions?.["io.modelcontextprotocol/ui"]?.mimeTypes?.includes(CARD_MIME) ===
  true

/** The words a CLI command takes after its name (dobby help --all lists them), for the commands that run through the CLI. */
const argsField = z
  .array(z.string().max(1000))
  .max(20)
  .optional()
  .describe("Extra words after the command, exactly as dobby takes them (dobby help --all): flags, a repo, a day, a size. The id, project, days and size fields come first.")
const opsOf = (tool: string) => actions.filter((a) => a.mcp.tool === tool).map((a) => a.mcp.op)
const oneOf = <T extends string>(xs: T[]) => z.enum(xs as [T, ...T[]])
const find = (tool: string, op: string): Action =>
  actions.find((a) => a.mcp.tool === tool && a.mcp.op === op) ??
  (() => {
    throw new Error(`no action for ${tool} ${op}`)
  })()

/** Array items and object keys in a tool call's input, nested ones included (the root itself is not counted). */
export const countElements = (v: unknown): number =>
  Array.isArray(v)
    ? v.length + v.reduce((n: number, x) => n + countElements(x), 0)
    : v && typeof v === "object"
      ? Object.keys(v).length + Object.values(v).reduce((n: number, x) => n + countElements(x), 0)
      : 0
const MAX_ELEMENTS = 200
const maxElements = () => config().mcp?.maxToolInputElements ?? MAX_ELEMENTS

/** defineTool's types are Signet's own zod; this wrapper keeps the handler typed from our zod and confines the cast. Input over mcp.maxToolInputElements is a tool error and the handler never runs. */
const tool = <S extends z.ZodObject>(d: {
  name: string
  title: string
  description: string
  annotations: NonNullable<McpTool["annotations"]>
  input: S
  handler: (i: z.output<S>, c: ToolContext) => unknown
}): McpTool =>
  defineTool({
    ...d,
    output: Result,
    handler: (i: z.output<S>, c: ToolContext) => {
      const n = countElements(i),
        max = maxElements()
      if (n <= max) return d.handler(i, c)
      const text = `Refused: the input has ${n} elements (array items and object keys), over the limit of ${max}. Send less at once. Nothing ran.`
      return toolResult({ isError: true, content: [{ type: "text", text }], structuredContent: { ok: false, text } })
    },
  } as never)

export function tools(db: DB, deps: Deps, apps = false): McpTool[] {
  const run = async (a: Action, args: Args): Promise<Out> => a.run(db, { ...args, agent: true }, deps)
  /** Ask the owner; act only on "confirmed". Anything else never acts: declined says so, unsupported posts the inbox card. */
  const ask = async (
    ctx: ToolContext,
    input: unknown,
    d: { sentence: string; buttons: Parameters<Deps["inbox"]>[1]; key: string; card?: string; plain?: boolean; stash?: () => void },
    act: () => Promise<Out>,
  ) => {
    const c = await confirm(ctx, { message: d.sentence, args: input })
    if (isConfirmPending(c)) return c
    if (c === "confirmed") {
      const o = await act()
      return ok(o.text, { outcome: "done" })
    }
    if (c === "declined") return ok("Not done: the owner said no (or the answer did not match this request). Nothing changed.", { outcome: "declined", ok: false })
    d.stash?.()
    await deps.inbox(
      `🟡 Needs you · ${d.card ?? d.sentence}\nClaude asked over MCP and the client could not ask you there. Nothing is done until you tap.`,
      d.buttons,
      d.key,
      d.plain ? { plain: true } : undefined,
    )
    return ok("Sent to your inbox for a tap. Nothing was done yet.", { outcome: "sent_to_inbox", ok: false })
  }
  /** dobby feedback over MCP: a scrubbed draft the owner reads and says yes to (inbox card when the client cannot ask); a similar open issue is offered as a +1 first. */
  const feedback = async (i: { text?: string; args?: string[] }, ctx: ToolContext) => {
    const F = await import("./feedback.ts")
    if (!F.settings().enabled) return ok("Feedback is off (feedback.enabled). Nothing sent.", { ok: false })
    if (!i.text?.trim()) return ok("feedback needs text: the user's own words.", { ok: false })
    const x = await F.buildDraft(db, i.args?.includes("--bug") ? "bug" : "idea", i.text),
      body = F.draftText(x),
      dup = await F.similar(x)
    if (dup) {
      // yes adds the +1; no moves on to a new issue; a client that cannot ask goes straight to the card for a new issue
      const c = await confirm(ctx, { message: `Add a +1 to #${dup.number} "${short(dup.title)}" instead of a new issue?`, args: i })
      if (isConfirmPending(c)) return c
      if (c === "confirmed") return ok((await F.plusOne(x, dup)).text, { outcome: "done" })
    }
    return ask(
      ctx,
      i,
      {
        sentence: `Post this ${x.kind === "bug" ? "bug report" : "idea"} to ${x.repo}? Dobby scrubbed it; read it first:\n\n${body}`,
        card: `Post feedback to ${x.repo}?\n\n${body}`,
        buttons: [{ text: "📮 Post", data: `feedbackpost ${F.draftKey(x)}` }],
        key: `mcp:feedback:${F.draftKey(x)}`,
        plain: true,
        stash: () => F.stashDraft(db, x),
      },
      async () => ({ text: (await F.post(x)).text }),
    )
  }
  const read = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  return [
    tool({
      name: "dobby_read",
      title: "Dobby status and tickets",
      description: `Read Dobby's state: status, plan limits, open tickets (paged), one ticket's steps, cost, scoreboard, reviewers (each review model's accuracy per project), receipt, pauses, the usage reports drain (spend that bought nothing) and overspend (spend above the setup's own numbers), and (owner only, needs DOBBY_STATS_REPORT_TOKEN) the usage-stats report from the owner's Worker (view stats-report). Use for "what is Dobby doing", "what is stuck", "how much of my plan is used", "show ticket 12", "what did it cost". Read-only; short by default. List returns 10 per page with nextCursor. Full logs and diffs are the dobby://ticket/<id>/log and /diff resources.`,
      annotations: read,
      input: z.object({
        view: oneOf(opsOf("dobby_read")).describe(
          "What to read. status = the one-screen answer; inbox = what waits for the owner; list = open tickets, 10 a page; show/cost need id; pauses = what is paused.",
        ),
        id: z.number().int().positive().optional().describe("Ticket id, for show and cost."),
        project: z.string().max(60).optional().describe("Project name, for status: shows only that project."),
        days: z.number().int().min(1).max(90).optional().describe("Days back, for scoreboard, receipt, drain and overspend (default 7) and reviewers (default 30)."),
        detail: z.enum(["short", "full"]).optional().describe("short (default) or full: more steps and runs for show, size and notes for list."),
        cursor: z.string().max(12).optional().describe("nextCursor from the previous list page."),
        args: argsField,
        since: z
          .string()
          .max(40)
          .optional()
          .describe(
            "For status, when watching: the token the last status gave (token: s-...), or a time. Nothing changed in ticket states, inbox or pauses = one line 'no change since <time>' plus the token; else the full status and a new token. Use it instead of re-reading the whole status.",
          ),
      }),
      handler: async (i, ctx) => {
        const o = await run(find("dobby_read", i.view), { id: i.id, project: i.project, days: i.days, detail: i.detail, cursor: i.cursor, args: i.args, since: i.since })
        const card = apps && showsApps(ctx) ? (i.view === "inbox" ? inboxCard(db) : i.view === "status" && !i.project ? statusCard(db) : undefined) : undefined // text stays exactly as without apps
        return ok(o.text, { nextCursor: o.nextCursor, card })
      },
    }),
    tool({
      name: "job_status",
      title: "Is a ticket's build running",
      description:
        "Where one running ticket is: its stage, last update, last step and how much of its build cap is used. Say so if the ticket is not running or does not exist. Read-only; the same text as dobby_read view job.",
      annotations: { ...read },
      input: z.object({ id: z.number().int().positive().describe("Ticket id.") }),
      handler: async (i) => ok(await jobText(db, i.id)),
    }),
    tool({
      name: "dobby_setup_progress",
      title: "Setup checklist",
      description:
        "While you onboard a new Dobby user (guide: dobby_docs read agent-setup), record where each setup stage stands so `dobby status` and the dashboard show a live checklist. Stages: machine, sign-in, repos, repo tests, chat, settings, background jobs, first ticket, first PR. Status: active, waiting (on the user), completed, skipped or failed. The note is one short line for the user: at most 256 characters, no code, paths or secrets (a refused note is dropped; the stage and status still save). It records only; it changes nothing else.",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      input: z.object({
        stage: oneOf([...STAGES]),
        status: oneOf([...STATUSES]),
        note: z.string().max(10000).optional().describe("One short line, at most 256 characters, no code, paths or secrets."),
      }),
      handler: (i) => {
        const r = saveProgress(db, i.stage, i.status, i.note)
        return ok(savedLine(i.stage, i.status, r.noteSaved))
      },
    }),
    tool({
      name: "dobby_docs",
      title: "Dobby manual",
      description:
        'Read the Dobby manual: list the pages, read one by topic, or search all pages for a word (page and matching lines, at most 20). Use for "how do I", "what does X mean", setup, config, billing, security, troubleshooting. Read-only. The same pages are resources at dobby://docs/<topic>.',
      annotations: { ...read },
      input: z.object({
        op: oneOf(opsOf("dobby_docs")).describe("list, read (needs topic) or search (needs query)."),
        topic: z.string().max(60).optional().describe("Page name or a unique prefix, for read."),
        query: z.string().max(200).optional().describe("Word or phrase, for search. Case-insensitive."),
      }),
      handler: async (i) => ok((await run(find("dobby_docs", i.op), { topic: i.topic, query: i.query })).text),
    }),
    tool({
      name: "dobby_ticket",
      title: "File or queue a ticket",
      description:
        "File a ticket (add), ask to start one (queue), or steer one: answer a question it asked (answer), add a hint for the next build (hint), change its title or done rule (edit), take it over (take-over: pauses it) or give its PR one more fix round (allow-round), act on a review finding (apply-finding, dismiss-finding, rule-from-finding), or arrange the queue: unqueue (back to the backlog), reorder (id above before, or last), goal (move id to a goal of its app), make-ticket and dismiss-idea (id is the idea's), or done (text: the merged PR that holds its work). An added ticket is agent-filed: it waits in the backlog for the owner's tap. Queueing one you filed goes to the owner's inbox. Ops after dismiss-idea run the dobby command of that name (words in args) and wait in the inbox for a tap.",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      input: z.object({
        op: oneOf(opsOf("dobby_ticket")),
        project: z.string().max(60).optional().describe("Project name, for add."),
        title: z.string().max(300).optional().describe("One line: what to build. For add and edit."),
        done_when: z.string().max(2000).optional().describe("How we know it is done. For add and edit (edit replaces the whole done rule)."),
        size: z.string().refine(isSize, { message: "not a configured size (dobby sizes lists them)" }).optional(),
        priority: z.number().int().min(0).max(100).optional(),
        id: z
          .number()
          .int()
          .positive()
          .optional()
          .describe(
            "Ticket id, for queue, unqueue, reorder, answer, hint, edit, take-over and allow-round; the idea id for make-ticket and dismiss-idea; the finding id for apply-finding, dismiss-finding and rule-from-finding. Also done.",
          ),
        text: z
          .string()
          .max(2000)
          .optional()
          .describe(
            "The owner's words, for answer and hint, or the rule text for rule-from-finding (they go into the ticket's done rule), or for done the merged PR (link or owner/repo#n), or for feedback what the user said, in their words.",
          ),
        before: z.number().int().positive().optional().describe("For reorder: the queued ticket id to go above. Leave out to go last."),
        goal: z.number().int().positive().optional().describe("For goal: the goal id (dobby goals <app> lists them)."),
        depends_on: z
          .union([z.number().int().positive(), z.array(z.number().int().positive()).max(50)])
          .optional()
          .describe(
            "For add and edit: a ticket id, or a list of ids, in the same project; the ticket is not built until all of them ship. For edit an empty list drops every dependency (the owner's client only: an agent cannot edit dependencies).",
          ),
        args: argsField,
      }),
      handler: async (i, ctx) => {
        if (i.op === "feedback") return feedback(i, ctx)
        if (i.op === "queue" && i.id && agentFiled(db, i.id)) {
          // an agent-filed ticket starts only on the owner's yes, asked by the client; the answer never comes from tool input
          const c = await confirm(ctx, { message: `Queue #${i.id} "${short(getTicket(db, i.id)?.title ?? "")}"? Claude filed it over MCP; it starts building only if you say yes.`, args: i })
          if (isConfirmPending(c)) return c
          if (c === "confirmed") return ok((await find("dobby_ticket", "queue").run(db, { id: i.id }, deps)).text, { outcome: "done" })
          if (c === "declined") return ok("Not done: the owner said no (or the answer did not match this request). Nothing changed.", { outcome: "declined", ok: false })
          // client cannot ask: fall through to the inbox card
        }
        const o = await run(find("dobby_ticket", i.op), {
          project: i.project,
          title: i.title,
          done_when: i.done_when,
          size: i.size,
          priority: i.priority,
          id: i.id,
          text: i.text,
          before: i.before,
          goal: i.goal,
          depends_on: i.depends_on,
          args: i.args,
        })
        return ok(o.text, { outcome: o.pending ? "sent_to_inbox" : undefined })
      },
    }),
    tool({
      name: "dobby_pause",
      title: "Pause, resume or pace Dobby",
      description:
        "Pause or resume Dobby's work, or list what is paused. Targets: all, builders, reviews, merges, deploys, planning, planning project <name> (only that project's planners; builds, reviews, merges and deploys keep running), scout, notify, project <name>, ticket <id>. Running builds finish their step, except pause all, which kills them (they resume from checkpoints) and so asks the owner first. op config-set changes one setting (key, value; unset = default), only for pacing, scout and quiet-hours keys, like pacing.weekCap. Ops after config-set run the dobby command of that name (words in args) and wait in the inbox for a tap.",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      input: z.object({
        op: oneOf(opsOf("dobby_pause")),
        target: z.string().max(60).optional().describe('Default builders. For example "deploys", "project shop", "ticket 12", "all".'),
        for: z.string().max(5).optional().describe("Auto-resume after 30m, 2h or 1d. Pause only."),
        key: z.string().max(80).optional().describe("A setting, like pacing.weekCap. For config-set."),
        value: z.string().max(2000).optional().describe('The new value as JSON or plain words: 90, true, "squash". For config-set.'),
        unset: z.boolean().optional().describe("config-set: put the setting back to its default instead."),
        args: argsField,
      }),
      handler: async (i, ctx) => {
        const go = () => run(find("dobby_pause", i.op), { target: i.target, for: i.for, key: i.key, value: i.value, unset: i.unset, args: i.args })
        if (resumesHeld(i.op, i.target)) {
          const t = i.target!.trim().toLowerCase()
          return ask(
            ctx,
            i,
            { sentence: `Resume ${t}? Merges and deploys it was holding run now, including queued production deploys.`, buttons: [{ text: "▶️ Resume", data: `resume ${t}` }], key: `mcp:resume:${t}` },
            go,
          )
        }
        if (!pausesAll(i.op, i.target)) {
          const o = await go()
          return ok(o.text, { outcome: o.pending ? "sent_to_inbox" : undefined })
        }
        return ask(
          ctx,
          i,
          {
            sentence: "Pause everything? Nothing new starts and the running builds are killed (they pick up from their checkpoints).",
            buttons: [{ text: "⏸ Pause all", data: "pause all" }],
            key: "mcp:pause:all",
          },
          go,
        )
      },
    }),
    tool({
      name: "dobby_decide",
      title: "Approve, decline, cancel, merge or deploy",
      description:
        'The owner\'s calls: approve or decline a ticket waiting at its gate, cancel a ticket (stops the build, closes its PR), merge a waiting PR, deploy a project, retry a stuck ticket (a PR in fixing is closed and the work starts over). Use for "merge it", "ship it", "deploy shop", "cancel ticket 12". Destructive: every call first asks the owner yes or no in their client. No answer or no = nothing happens. A client that cannot ask sends it to the owner\'s inbox for a tap. Ops after confirm run the dobby command of that name (words in args): builds, reviews, jobs, setup changes.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      input: z.object({
        op: oneOf(opsOf("dobby_decide")),
        id: z.number().int().positive().optional().describe("Ticket id. For approve, decline, cancel, merge, retry."),
        project: z.string().max(60).optional().describe("Project name. For deploy and confirm (a newly joined project: its tickets are built only after)."),
        args: argsField,
      }),
      handler: async (i, ctx) => {
        const a = find("dobby_decide", i.op)
        return ask(ctx, i, decision(db, i.op, i, deps), () => run(a, { id: i.id, project: i.project, args: i.args }))
      },
    }),
    tool({
      name: "dobby_setup",
      title: "Set up Dobby from a plan",
      description:
        "Setup as data, the same code as `dobby setup --plan` and `--apply`. op plan: JSON with the machine checks, the repos found with guessed install/test/deploy/appStart/migrations commands and how sure each guess is, and the questions with recommended answers (repos, what to work on, safety preset as do-alone/waits-for-you lists, weekly cap, chat app). Writes nothing. op apply: plan = that JSON with the owner's answers; asks the owner first, then writes project files and settings. Values already set are kept; safe to run twice. Secrets are never in a plan: the owner runs dobby secrets set in a terminal.",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      input: z.object({
        op: z.enum(["plan", "apply"]),
        projects: z.array(z.string().max(500)).max(10).optional().describe("For plan: folders to look for repos in. Default: the configured and common ones."),
        plan: z.string().max(200_000).optional().describe("For apply: the plan JSON, as text, with the answers filled in."),
      }),
      handler: async (i, ctx) => {
        const { makePlan, applyPlan } = await import("./setup-plan.ts")
        if (i.op === "plan") return ok(JSON.stringify(await makePlan({ projects: i.projects }), null, 2))
        let plan: unknown
        try {
          plan = JSON.parse(i.plan ?? "")
        } catch {
          return ok("plan is not JSON. Get one with op plan. Nothing was done.", { ok: false })
        }
        const c = await confirm(ctx, { message: "Apply this setup plan? It adds the chosen repos as projects and saves the answers; values you already set are kept.", args: i })
        if (isConfirmPending(c)) return c
        if (c !== "confirmed")
          return ok(
            c === "declined"
              ? "Not done: the owner said no. Nothing changed."
              : "This client cannot ask the owner. Nothing was done: save the plan to a file and run dobby setup --apply <file> in a terminal.",
            { ok: false, outcome: c === "declined" ? "declined" : "not_asked" },
          )
        const r = await applyPlan(plan, { root: ROOT, db })
        return ok(r.lines.join("\n"), { ok: r.ok, outcome: r.ok ? "done" : undefined })
      },
    }),
  ]
}

/** The folders in this install's skills/ that hold a SKILL.md. */
const skillNames = () =>
  readdirSync(`${ROOT}skills`)
    .filter((n) => /^[\w.-]+$/.test(n) && existsSync(`${ROOT}skills/${n}/SKILL.md`))
    .sort()

export function resources(db: DB, deps: Deps, apps = false) {
  const md = "text/markdown"
  const id = (v: Record<string, string>) => {
    const n = Number(v.id)
    return Number.isInteger(n) && n > 0 ? n : null
  }
  return [
    ...(apps ? [defineResource({ name: "card", title: "Dobby card", description: "The status and inbox cards (MCP Apps).", mimeType: CARD_MIME, uri: CARD_URI, read: () => CARD_HTML })] : []),
    defineResource({
      name: "docs",
      title: "Dobby manual page",
      description: "A page of the Dobby manual.",
      mimeType: md,
      template: "dobby://docs/{topic}",
      list: () => pages().map((p) => ({ uri: `dobby://docs/${p.name}`, name: p.name, title: p.title, description: p.summary, mimeType: md })),
      read: ({ variables }) => {
        const r = docsCommand(variables.topic)
        return r.code ? null : r.out
      },
    }),
    defineResource({
      name: "skills",
      title: "Dobby skill",
      description: "A skill Dobby's team uses (SKILL.md).",
      mimeType: md,
      template: "skill://{name}/SKILL.md",
      list: () => skillNames().map((n) => ({ uri: `skill://${n}/SKILL.md`, name: n, mimeType: md })),
      read: ({ variables }) => {
        const n = variables.name
        return n && skillNames().includes(n) ? readFileSync(`${ROOT}skills/${n}/SKILL.md`, "utf8") : null
      },
    }),
    defineResource({
      name: "ticket-log",
      title: "Ticket log",
      description: "Every step the ticket's graph took, with tokens and cost (the `dobby show` output).",
      mimeType: "text/plain",
      template: "dobby://ticket/{id}/log",
      read: async ({ variables }) => {
        const n = id(variables)
        return n && db.prepare("SELECT 1 FROM tickets WHERE id=?").get(n) ? safe(await showText(db, n, "full")) : null
      },
    }),
    defineResource({
      name: "ticket-diff",
      title: "Ticket diff",
      description: "git diff of the ticket's branch against its base, clipped at 200 KB.",
      mimeType: "text/x-diff",
      template: "dobby://ticket/{id}/diff",
      read: ({ variables }) => {
        const n = id(variables)
        return n && db.prepare("SELECT 1 FROM tickets WHERE id=?").get(n) ? redact(ticketDiff(db, n, deps)) : null
      },
    }),
  ]
}

export function prompts(db: DB) {
  const waiting = () => needsMe(db, Date.now())
  return [
    definePrompt({
      name: "morning_status",
      title: "Morning status",
      description: "Status, plan limits and what waits for the owner.",
      render: () => {
        const w = waiting()
        return safe(
          `Give me my Dobby morning status in a few plain lines: what is building, what shipped, what is stuck, how much of my plan is used, and what waits for me. Do not decide anything for me.\n\nSTATUS\n${statusText(db, Date.now(), limitsNow(db))}\n\nLIMITS\n${limitsText(limitsNow(db))}\n\nWAITS FOR ME\n${w.length ? w.map((g) => `${g.reason} (${g.items.length}): ${g.items.map((i) => `#${i.id ?? "-"} ${i.title}`).join("; ")}`).join("\n") : "Nothing."}`,
        )
      },
    }),
    definePrompt({
      name: "triage_inbox",
      title: "Triage my inbox",
      description: "List what waits for the owner, one line each, and ask what to do with each.",
      render: () => {
        const w = waiting().flatMap((g) => g.items.map((i) => `#${i.id ?? "-"} ${i.app ?? ""} ${i.title} (${g.reason}, ${i.since}) - ${g.action}`))
        return safe(
          w.length
            ? `These wait for me. List them one line each, then ask me about each one in turn: approve, decline, cancel, queue again, or leave it. Act only on my answer, with dobby_decide or dobby_ticket (decide asks me first).\n\n${w.join("\n")}`
            : "Nothing waits for me in Dobby. Say so in one line.",
        )
      },
    }),
  ]
}

/** The server for one connection. `deps` is what tests replace (merge, deploy, inbox). The confirm key is per process: one process serves every round of a flow on stdio. */
export function createDobbyServer(db: DB, deps: Deps = real, key: Uint8Array = randomBytes(32), apps = config().mcp?.apps === true) {
  const server = createMcpServer({
    name: "dobby",
    version: VERSION,
    instructions: INSTRUCTIONS,
    tools: tools(db, deps, apps),
    resources: resources(db, deps, apps),
    prompts: prompts(db),
    confirm: { key },
    onError: (err, meta) => console.error(`dobby mcp: ${meta.tool}: ${redact(err instanceof Error ? err.message : String(err))}`), // the client only sees "Internal error"
  })
  // Signet's defineTool has no _meta, so link the card to dobby_read on the registered tool (public update(); the map is the SDK's private field).
  if (apps)
    (server as unknown as { _registeredTools: Record<string, { update(u: { _meta: Record<string, unknown> }): void }> })._registeredTools.dobby_read.update({
      _meta: { ui: { resourceUri: CARD_URI }, "ui/resourceUri": CARD_URI },
    })
  return server
}

/** `dobby mcp`: serve on stdio until the client closes it. console.log would corrupt the protocol: it goes to stderr. */
export async function serve(db: DB = open()) {
  console.log = console.info = console.warn = console.debug = (...a: unknown[]) => console.error(...a)
  noteUse(db, "mcp_stdio")
  const h = serveStdio(() => createDobbyServer(db))
  await new Promise<void>((r) => {
    ;(process.stdin.once("end", r), process.stdin.once("close", r))
  })
  await h.close().catch(() => {})
}
