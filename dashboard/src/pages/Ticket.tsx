// One ticket: what it is, where it stands, what it built, did it pass, what it cost, and what you can do.
import { Markdown } from "@dapplelight/signet-ui/components/markdown"
import { ArrowLeft, ArrowUpRight, Check, ChevronDown, ChevronRight } from "lucide-react"
import { useEffect, useRef, useState, type ReactNode } from "react"
import { age, cleanNote, codePaths, duration, plural, shortPaths, statusWord, stepWord, usd, ago } from "../../design/format.ts"
import { pauses } from "../../design/projects.ts"
import { ACTION_HINT, ACTION_KEYS, ACTION_WORDS, FINDING_STATE, RARE, retryHelps, SEVERITY_ORDER, stageState, stageWord, ticketActions, type TicketAction } from "../../design/ticket.ts"
import { ActBtn, Btn, CopyCmd, Confirm, Empty, ErrorState, Fold, Mark, Rows, Section, useAct } from "../components/ui.tsx"
import { useApi, useSnapshot, type FindingView, type TicketDetail } from "../lib/api.ts"
import { navigate } from "../lib/router.tsx"

type Stage = NonNullable<NonNullable<TicketDetail["trace"]>["stages"]>[number]
type Trace = NonNullable<TicketDetail["trace"]>
type Extra = {
  size?: string
  goal?: string | null
  created?: string
  updated?: string
  telemetry?: Telemetry | null
  reviews?: { verdict: string; at: string; by: string | null; choice: string | null; cost: number | null }[]
}
type Telemetry = {
  events: number
  toolCalls: number
  toolFailures: number
  denials: number
  apiErrors: number
  toolMin: number
  modelMin: number
  usd: number
  tools: { tool: string; calls: number; failed: number; p90Ms: number | null; totalSec: number }[]
  problems: { at: string; kind: string | null; what: string; tool: string | null; detail: string }[]
}

export default function Ticket({ id }: { id?: number }) {
  // a missing ticket stops polling and is not retried, so the page settles on "no ticket" instead of flickering
  const q = useApi<TicketDetail & Extra>(`/api/ticket/${id}`, {
    refetchInterval: (x) => (x.state.error ? false : 5000),
    retry: (n, e) => !String((e as Error).message).includes("no such ticket") && n < 3,
  })
  const snap = useSnapshot().data
  if (q.isLoading)
    return (
      <div>
        <div className="skeleton mb-4 h-4 w-40" />
        <div className="skeleton mb-3 h-9 w-2/3" />
        <Rows n={6} />
      </div>
    )
  if (q.error) {
    if (String((q.error as Error).message).includes("no such ticket"))
      return (
        <div>
          <BackLink />
          <h1 className="t-page">There is no ticket {id}</h1>
          <p className="t-body mt-3">It may have been folded into another one. Search for it with ⌘K.</p>
        </div>
      )
    return (
      <div>
        <BackLink />
        <ErrorState error={q.error} retry={() => void q.refetch()} />
      </div>
    )
  }
  const t = q.data!
  const row = snap?.inbox.rows.find((r) => r.id === t.id)
  const paused = pauses(snap).some((p) => p.scope === `ticket #${t.id}`)
  const build = [...(t.timeline ?? [])].reverse().find((s) => s.kind === "build" && s.output.trim() && !/^\s*BLOCKED:/i.test(s.output))
  return (
    <article>
      <BackLink />
      <Header t={t} rowStatus={row ? cleanNote(row.status) : null} paused={paused} actions={ticketActions(t.status, row, paused)} rowDetail={row?.detail ?? null} />
      <div className="mt-12 grid gap-x-16 gap-y-2 xl:grid-cols-[minmax(0,1fr)_19rem]">
        <div className="min-w-0">
          <DoneWhen t={t} />
          {build ? (
            <Section title="What was built">
              <DoneText text={/[.!?)`"'\]]\s*$/.test(build.output) ? build.output : `${build.output.trimEnd()}…`} />
              <p className="t-small mt-3">
                From the last build, {ago(build.at)}.{/[.!?)`"'\]]\s*$/.test(build.output) ? "" : " Dobby keeps only the start of the builder's summary; it stops here."}
              </p>
            </Section>
          ) : null}
          <Steps t={t} />
          <Review t={t} />
          <Changes t={t} />
          <Telemetry t={t} />
        </div>
        <aside className="min-w-0">
          <Facts t={t} />
          <Hint t={t} />
        </aside>
      </div>
    </article>
  )
}

function BackLink() {
  return (
    <button type="button" onClick={() => (history.length > 1 ? history.back() : navigate("/"))} className="t-meta mb-6 inline-flex items-center gap-1.5 hover:text-text-primary">
      <ArrowLeft className="size-4" aria-hidden />
      Back
    </button>
  )
}

// ── Header and actions ──────────────────────────────────────────────────────
function Header({ t, rowStatus, rowDetail, actions, paused }: { t: TicketDetail & Extra; rowStatus: string | null; rowDetail: string | null; actions: TicketAction[]; paused: boolean }) {
  const { run, busy } = useAct()
  const [mode, setMode] = useState<null | "edit" | "answer" | "takeOver" | "done" | "decline">(null)
  const [title, setTitle] = useState(t.fullTitle ?? t.title)
  const [text, setText] = useState("")
  const [pr, setPr] = useState("")
  const broken = t.status === "failed"
  // held for a setup failure (setupFailures): the note is "Waiting on setup: <cause> Fix: <fix>"; the cause and its fix are shown here, not as a failure note
  const setup = t.status === "waiting" ? (t.note ?? "").match(/^Waiting on setup: (.*?) Fix: (.*)$/s) : null
  const sentence = setup ? "" : rowStatus || (t.note && !/^https?:\/\/\S+$/.test(t.note.trim()) ? cleanNote(t.note) : "")
  const body = (a: TicketAction): Record<string, unknown> & { action: string } =>
    a === "queue" ? { action: "queue", ticket: t.id } : a === "pause" || a === "resume" ? { action: a, kind: "ticket", ticket: t.id } : { action: a, id: t.id }
  // Up to three actions in the row (the likely ones), the rest under More; Retry is green only when it may help.
  const main = actions.filter((a) => !RARE.has(a)).slice(0, 3)
  const more = actions.filter((a) => !main.includes(a))
  const canEdit = t.status !== "shipped" && t.status !== "declined" && mode !== "edit"
  const menu = useRef<HTMLDetailsElement>(null)
  useEffect(() => {
    const close = (e: MouseEvent) => {
      if (menu.current && !menu.current.contains(e.target as Node)) menu.current.removeAttribute("open")
    }
    document.addEventListener("click", close)
    return () => document.removeEventListener("click", close)
  }, [])
  const failsInARow = (() => {
    let n = 0
    for (const r of [...t.runs].reverse()) {
      if (r.ok) break
      n++
    }
    return n
  })()
  const helps = retryHelps([t.note ?? "", rowStatus ?? "", ...t.runs.slice(-2).map((r) => r.reason ?? "")].join(" "), failsInARow)
  const press = (a: TicketAction) => {
    if (a === "answer" || a === "takeOver" || a === "done") return setMode(mode === a ? null : a)
    void run(body(a))
  }
  return (
    <header>
      <p className="t-meta mb-3 flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="text-text-primary">{t.app}</span>
        <span aria-hidden className="text-text-muted">
          ·
        </span>
        <span className={broken ? "broken font-medium" : "font-medium text-text-primary"}>{paused ? "Paused" : statusWord(t.status)}</span>
        {t.size ? (
          <>
            <span aria-hidden className="text-text-muted">
              ·
            </span>
            <span>Size {t.size}</span>
          </>
        ) : null}
        <span aria-hidden className="text-text-muted">
          ·
        </span>
        <span className="mono text-[0.8125rem] text-text-muted">#{t.id}</span>
      </p>
      {mode === "edit" ? (
        <form
          className="max-w-[60rem]"
          onSubmit={(e) => {
            e.preventDefault()
            void run({ action: "edit", id: t.id, title: title.trim() }).then((r) => {
              if (r?.ok) setMode(null)
            })
          }}
        >
          <label className="label" htmlFor="tk-title">
            Title
          </label>
          <input id="tk-title" className="field !text-[1.375rem] font-semibold" autoFocus value={title} maxLength={300} onChange={(e) => setTitle(e.target.value)} />
          <div className="mt-3 flex gap-2">
            <ActBtn kind="primary" type="submit" disabled={!title.trim()}>
              Save title
            </ActBtn>
            <Btn kind="ghost" onClick={() => setMode(null)}>
              Cancel
            </Btn>
          </div>
        </form>
      ) : (
        <h1 className="t-page max-w-[60rem]">{t.fullTitle ?? t.title}</h1>
      )}
      {setup ? (
        <div className="mt-4 flex max-w-[70ch] flex-wrap items-start justify-between gap-x-3">
          <p className="t-meta min-w-0">
            {cleanNote(setup[1].replace(/\.$/, ""), 160)}. Retries by itself once this clears.{setup[2].startsWith("dobby ") ? null : <> {cleanNote(setup[2], 140)}</>}
          </p>
          {setup[2].startsWith("dobby ") ? <CopyCmd cmd={setup[2]} className="max-sm:mt-2" /> : null}
        </div>
      ) : null}
      {sentence ? (
        <div className="mt-4 max-w-[70ch]">
          <Fold summary={<span className={broken ? "text-text-primary" : ""}>{sentence}</span>} full={shortPaths(rowDetail ?? t.note ?? "")} label="Show the full note" mono={false} />
        </div>
      ) : null}
      <div className="mt-6 flex flex-wrap items-center gap-2" data-page-actions>
        {main.map((a, i) => (
          <ActBtn
            key={a}
            title={ACTION_HINT[a]}
            kind={t.status === "waiting" && a === "retry" ? "ghost" : i === 0 && a !== "unqueue" && (a !== "retry" || helps) ? "primary" : "default"}
            data-key={ACTION_KEYS[a]}
            keyHint={i === 0 ? ACTION_KEYS[a]?.toUpperCase() : undefined}
            busy={busy(body(a))}
            onClick={() => press(a)}
            aria-label={a === "budgetMore" ? `Give #${t.id} 50% more budget` : a === "splitRest" ? `Split the rest of #${t.id}` : undefined}
            aria-expanded={a === "answer" || a === "takeOver" || a === "done" ? mode === a : undefined}
          >
            {a === "answer" ? "Answer the question" : ACTION_WORDS[a]}
          </ActBtn>
        ))}
        {t.pr ? (
          <a className="btn btn-ghost" href={t.pr.url} target="_blank" rel="noreferrer">
            PR <span className="mono">{t.pr.pr}</span>
            <ArrowUpRight className="size-4" aria-hidden />
          </a>
        ) : null}
        {more.length || canEdit ? (
          <details className="relative" ref={menu}>
            <summary className="btn btn-ghost list-none" aria-label="More actions">
              More
              <ChevronDown className="size-4" aria-hidden />
            </summary>
            <div className="overlay absolute left-0 z-30 mt-1 flex min-w-[12rem] flex-col p-1" role="menu">
              {more.map((a) => (
                <ActBtn
                  key={a}
                  role="menuitem"
                  kind="ghost"
                  className="!justify-start"
                  data-key={ACTION_KEYS[a]}
                  busy={busy(body(a))}
                  onClick={() => {
                    menu.current?.removeAttribute("open")
                    press(a)
                  }}
                >
                  {ACTION_WORDS[a]}
                </ActBtn>
              ))}
              {canEdit ? (
                <ActBtn
                  role="menuitem"
                  kind="ghost"
                  className="!justify-start"
                  data-key="e"
                  onClick={() => {
                    menu.current?.removeAttribute("open")
                    setMode("edit")
                  }}
                >
                  Edit title
                </ActBtn>
              ) : null}
            </div>
          </details>
        ) : null}
      </div>
      {mode === "answer" ? (
        <form
          className="mt-5 max-w-[64ch]"
          onSubmit={(e) => {
            e.preventDefault()
            void run({ action: "answer", id: t.id, text }).then((r) => {
              if (r?.ok) {
                setMode(null)
                setText("")
              }
            })
          }}
        >
          {rowDetail ? <div className="prose-plain mb-4 rounded-lg bg-bg-surface p-4">{rowDetail}</div> : null}
          <label className="label" htmlFor="tk-answer">
            Your answer
          </label>
          <textarea
            id="tk-answer"
            className="field"
            autoFocus
            value={text}
            maxLength={2000}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) e.currentTarget.form?.requestSubmit()
            }}
          />
          <div className="mt-3 flex gap-2">
            <ActBtn kind="primary" type="submit" disabled={!text.trim()}>
              Send answer
            </ActBtn>
            <Btn kind="ghost" onClick={() => setMode(null)}>
              Cancel
            </Btn>
          </div>
        </form>
      ) : null}
      {mode === "takeOver" ? (
        <Confirm
          text="Dobby pauses this ticket and leaves its branch to you."
          yes="Take over"
          onYes={() => {
            setMode(null)
            void run(body("takeOver"))
          }}
          onNo={() => setMode(null)}
        />
      ) : null}
      {mode === "done" ? (
        <form
          className="mt-5 flex max-w-[48rem] flex-wrap items-end gap-3 rounded-xl bg-bg-surface p-4"
          onSubmit={(e) => {
            e.preventDefault()
            void run({ action: "done", id: t.id, ...(pr.trim() ? { pr: pr.trim() } : {}) }).then((r) => {
              if (r?.ok) setMode(null)
            })
          }}
        >
          <div className="min-w-[16rem] flex-1">
            <label className="label" htmlFor="tk-pr">
              The work landed elsewhere. Which pull request? <span className="font-normal text-text-muted">(optional)</span>
            </label>
            <input id="tk-pr" className="field" value={pr} onChange={(e) => setPr(e.target.value)} placeholder="owner/repo#123 or a PR link" />
          </div>
          <ActBtn kind="primary" type="submit">
            Mark done
          </ActBtn>
          <Btn kind="ghost" onClick={() => setMode(null)}>
            Cancel
          </Btn>
        </form>
      ) : null}
    </header>
  )
}

// ── Done when ───────────────────────────────────────────────────────────────
function DoneWhen({ t }: { t: TicketDetail }) {
  const { run } = useAct()
  const [editing, setEditing] = useState(() => new URLSearchParams(location.search).get("edit") === "1" && t.status !== "shipped" && t.status !== "declined") // "Edit ticket" on Home opens it
  const [text, setText] = useState(t.doneWhen ?? "")
  const open = t.status !== "shipped" && t.status !== "declined"
  return (
    <Section
      title="Done when"
      aside={
        open && !editing ? (
          <ActBtn
            size="sm"
            kind="ghost"
            onClick={() => {
              setText(t.doneWhen ?? "")
              setEditing(true)
            }}
          >
            Edit
          </ActBtn>
        ) : null
      }
    >
      {editing ? (
        <form
          onSubmit={(e) => {
            e.preventDefault()
            void run({ action: "edit", id: t.id, done_when: text }).then((r) => {
              if (r?.ok) setEditing(false)
            })
          }}
        >
          <label className="sr-only" htmlFor="tk-done">
            Done when
          </label>
          <textarea id="tk-done" className="field" rows={4} autoFocus maxLength={2000} value={text} onChange={(e) => setText(e.target.value)} />
          <div className="mt-3 flex gap-2">
            <ActBtn kind="primary" type="submit">
              Save
            </ActBtn>
            <Btn kind="ghost" onClick={() => setEditing(false)}>
              Cancel
            </Btn>
          </div>
        </form>
      ) : t.doneNote === "drafting" ? (
        <p className="t-body">Dobby is drafting this line now.</p>
      ) : t.doneWhen ? (
        <>
          <DoneText text={t.doneWhen} />
          {t.doneNote === "drafted" ? <p className="t-small mt-2">Drafted by Dobby, not yet checked by you.</p> : null}
        </>
      ) : (
        <Empty title="No done-when line.">The Tester judges the work against this line. {open ? "Add one so it knows when to stop." : ""}</Empty>
      )}
    </Section>
  )
}

/** The done-when line as markdown. The tester's notes Dobby appends ("Last try failed testing: ...") become a list of findings; a long text or a diff folds after a few lines. */
function DoneText({ text }: { text: string }) {
  const [open, setOpen] = useState(false)
  const [goal, ...notes] = text.split(/\n(?=Last try failed testing:)/)
  const hard = (x: string) => (x.includes("```") ? x : x.replace(/([^\n])\n(?!\n|\s*[-*] |\s*\d+[.)] )/g, "$1  \n")) // a single line break stays a break
  const md = [
    codePaths(hard(goal.trim())),
    ...notes.map(
      (n) =>
        `**Last try failed testing**\n\n${n
          .replace(/^Last try failed testing:\s*/, "")
          .split(/\n+|(?<=\.)\s+(?=\d+[.)]\s)/)
          .filter((l) => l.trim())
          .map((l) => `- ${l.replace(/^\s*(?:[-*]|\d+[.)])\s*/, "")}`)
          .join("\n")}`,
    ),
  ].join("\n\n")
  const long = md.length > 700 || /```|^[+-]{3} /m.test(md)
  return (
    <div>
      <div className={`md text-text-primary ${long && !open ? "max-h-56 overflow-hidden [mask-image:linear-gradient(to_bottom,black_70%,transparent)]" : ""}`}>
        <Markdown>{md}</Markdown>
      </div>
      {long ? (
        <button type="button" className="t-meta mt-2 underline underline-offset-4 hover:text-text-primary" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? "Show less" : "Show all of it"}
        </button>
      ) : null}
    </div>
  )
}

// ── Steps (the trace) ───────────────────────────────────────────────────────
function Steps({ t }: { t: TicketDetail }) {
  const tr = t.trace
  if (!tr || !tr.stages.length) {
    const tl = t.timeline ?? []
    if (!tl.length) return null
    return (
      <Section title="Steps" count={tl.length}>
        <ol className="rows">
          {tl.map((s, i) => (
            <li key={i} className="flex items-baseline justify-between gap-4 py-3">
              <span>
                <Mark state={s.ok ? "pass" : "fail"} word={stepWord(s.kind)} />
              </span>
              <span className="t-small tnum">
                {duration(s.ms)} · {usd(s.usd)}
              </span>
            </li>
          ))}
        </ol>
      </Section>
    )
  }
  return (
    <Section
      title="Steps"
      aside={
        <span className="t-meta tnum">
          {duration(tr.ms)} in all · {usd(tr.usd)}
          {tr.running ? " · running" : ""}
        </span>
      }
    >
      <StageList trace={tr} />
      {tr.decisions.length ? <Decisions list={tr.decisions} /> : null}
    </Section>
  )
}

/** Decisions grouped by kind ("guard deny" x 9), each group one line; the reasons fold away. */
function Decisions({ list }: { list: Trace["decisions"] }) {
  const groups = [...list.reduce((m, d) => m.set(d.what, [...(m.get(d.what) ?? []), d]), new Map<string, Trace["decisions"]>())]
  const words = (w: string, n: number) =>
    w === "guard deny" ? `The guard blocked ${plural(n, "command")}` : n > 1 ? `${w.replace(/^\w/, (c) => c.toUpperCase())} (${n})` : w.replace(/^\w/, (c) => c.toUpperCase())
  return (
    <div className="mt-8">
      <h3 className="t-group mb-2">Decisions Dobby made</h3>
      <ul className="rows">
        {groups.map(([what, ds]) => (
          <li key={what} className="py-3">
            {ds.length === 1 ? (
              <>
                <p className="text-[0.9375rem] text-text-primary">{words(what, 1)}</p>
                <p className="t-meta">
                  {ds[0].reason} <span className="text-text-muted">· {ago(ds[0].at)}</span>
                </p>
              </>
            ) : (
              <details>
                <summary className="flex items-center gap-1.5 text-[0.9375rem] text-text-primary">
                  <ChevronRight className="size-4 text-text-muted" aria-hidden />
                  {words(what, ds.length)}
                </summary>
                <ul className="mt-2 space-y-2 pl-6">
                  {ds.map((d, i) => (
                    <li key={i} className="t-meta">
                      {d.reason} <span className="text-text-muted">· {ago(d.at)}</span>
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </li>
        ))}
      </ul>
    </div>
  )
}

function StageList({ trace }: { trace: Trace }) {
  const max = Math.max(1, ...trace.stages.map((s) => s.ms))
  // In the order they finished: a merge that waits on its review lists after the review it waited on.
  const order = [...trace.stages].sort((a, b) => (a.end ?? "9").localeCompare(b.end ?? "9") || a.start.localeCompare(b.start))
  return (
    <ol className="rows">
      {order.map((s, i) => (
        <StageRow key={i} s={s} max={max} />
      ))}
    </ol>
  )
}

function StageRow({ s, max }: { s: Stage; max: number }) {
  const [open, setOpen] = useState(false)
  const st = stageState(s)
  const word = stageWord(s.name)
  const calls = s.calls.length
  return (
    <li className="py-3">
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-4">
        <div className="min-w-0">
          <button
            type="button"
            disabled={!calls && !s.reason}
            onClick={() => setOpen(!open)}
            aria-expanded={calls || s.reason ? open : undefined}
            className="flex items-center gap-2 text-left disabled:cursor-default"
          >
            <Mark state={st} word={st === "wait" ? (/^waiting/i.test(word) ? word : `${word}, waiting`) : st === "run" ? `${word}, running` : st === "fail" ? `${word}, failed` : word} />
            {calls || s.reason ? <ChevronRight className={`size-3.5 text-text-muted transition-transform ${open ? "rotate-90" : ""}`} aria-hidden /> : null}
          </button>
          {s.reason && !open ? <p className="t-small ml-6 mt-0.5">{cleanNote(s.reason, 120)}</p> : null}
        </div>
        <span className="t-small tnum whitespace-nowrap">
          {duration(s.ms)}
          {s.usd ? ` · ${usd(s.usd)}` : ""}
        </span>
      </div>
      {/* the bar: how long this step took next to the longest one */}
      <div className="ml-6 mt-2 h-1 rounded-full bg-bg-elevated" aria-hidden>
        <div className={`h-1 rounded-full ${st === "fail" ? "bg-destructive" : s.wait ? "bg-border-strong" : "bg-text-secondary"}`} style={{ width: `${Math.max(1, (s.ms / max) * 100)}%` }} />
      </div>
      {open ? (
        <div className="ml-6 mt-3 space-y-3">
          {s.reason ? <div className="pre">{s.reason}</div> : null}
          {s.calls.map((c, j) => (
            <div key={j} className="rounded-lg bg-bg-surface px-4 py-3">
              <p className="t-meta">
                <span className="text-text-primary">{c.model}</span>
                {c.kind ? ` · ${stepWord(c.kind)}` : ""} · {duration(c.ms)} · {usd(c.usd)}
                {c.in != null ? (
                  <>
                    {" "}
                    ·{" "}
                    <span className="mono">
                      {fmtTok(c.in)} in, {fmtTok(c.out ?? 0)} out{c.cache ? `, ${fmtTok(c.cache)} cached` : ""}
                    </span>
                  </>
                ) : null}
              </p>
              {c.tools.length ? (
                <p className="t-small mt-1">
                  {plural(c.tools.length, "tool call")}: {summarizeTools(c.tools)}
                </p>
              ) : null}
              {c.tools.some((x) => x.denied) ? (
                <p className="mt-1 text-sm broken">
                  Blocked:{" "}
                  {c.tools
                    .filter((x) => x.denied)
                    .map((x) => `${x.name} (${x.denied})`)
                    .slice(0, 3)
                    .join(", ")}
                </p>
              ) : null}
              {c.prompt ? <Fold full={c.prompt} label="Show the prompt" /> : null}
            </div>
          ))}
        </div>
      ) : null}
    </li>
  )
}
const fmtTok = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : String(n))
function summarizeTools(tools: { name: string; ok: boolean | null }[]) {
  const m = new Map<string, [number, number]>()
  for (const t of tools) {
    const v = m.get(t.name) ?? [0, 0]
    v[0]++
    if (t.ok === false) v[1]++
    m.set(t.name, v)
  }
  return [...m].map(([n, [c, f]]) => `${n} ${c}${f ? ` (${f} failed)` : ""}`).join(", ")
}

// ── Review ──────────────────────────────────────────────────────────────────
function Review({ t }: { t: TicketDetail }) {
  if (!t.pr && !t.rounds.length && !t.findings.length) return null
  // Once a ticket shipped, a finding still open is history: it lists with the rest, marked as left open at merge, with no buttons.
  const live = t.status !== "shipped" && t.status !== "declined"
  const open = live ? t.findings.filter((f) => f.state === "open").sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]) : []
  const closed = t.findings.filter((f) => !open.includes(f))
  return (
    <Section title="Review" aside={t.rounds.length ? <span className="t-meta">{plural(t.rounds.length, "round")}</span> : null}>
      {t.rounds.length ? (
        <ol className="mb-8 space-y-3">
          {t.rounds.map((r) => (
            <li key={r.n} className="flex gap-3">
              <span className="mt-0.5">
                <Mark state={r.verdict === "pass" ? "pass" : "fail"} word={`Round ${r.n}`} />
              </span>
              <span className="t-body min-w-0">
                {r.what} <span className="text-text-muted">· {ago(r.at)}</span>
              </span>
            </li>
          ))}
        </ol>
      ) : (
        <p className="t-body mb-6">{t.pr ? "The reviewer has not finished a round on this pull request yet." : ""}</p>
      )}
      {open.length ? (
        <>
          <h3 className="t-group mb-2">{plural(open.length, "open finding")}</h3>
          <ul className="rows">
            {open.map((f) => (
              <Finding key={f.id} f={f} />
            ))}
          </ul>
        </>
      ) : !live && t.findings.some((f) => f.state === "open") ? (
        <p className="t-body">Merged with {plural(t.findings.filter((f) => f.state === "open").length, "finding")} left open.</p>
      ) : t.findings.length ? (
        <p className="t-body">Every finding is dealt with.</p>
      ) : null}
      {closed.length ? <FoldFindings list={closed} live={live} /> : null}
      {t.reviewTrace ? (
        <details className="mt-6">
          <summary className="t-meta inline-flex items-center gap-1.5 hover:text-text-primary">
            <ChevronRight className="size-4" aria-hidden />
            How the review ran
          </summary>
          <div className="mt-3">
            <StageList trace={t.reviewTrace} />
          </div>
        </details>
      ) : null}
    </Section>
  )
}

function FoldFindings({ list, live }: { list: FindingView[]; live: boolean }) {
  const [open, setOpen] = useState(false)
  return (
    <div className="mt-4">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="t-meta inline-flex items-center gap-1.5 hover:text-text-primary">
        <ChevronRight className={`size-4 transition-transform ${open ? "rotate-90" : ""}`} aria-hidden />
        {plural(list.length, "finding")} {live ? "dealt with" : "from the review"}
      </button>
      {open ? (
        <ul className="rows mt-2">
          {list.map((f) => (
            <Finding key={f.id} f={f} live={live} />
          ))}
        </ul>
      ) : null}
    </div>
  )
}

/** Every line of a merged finding; past 5 the rest folds away. */
function Where({ at }: { at: { file: string; line: number }[] }) {
  const [all, setAll] = useState(false)
  const long = at.length > 5
  return (
    <div className="mt-2">
      <ul aria-label="Where" className="grid gap-1">
        {(long && !all ? at.slice(0, 5) : at).map((a) => (
          <li key={`${a.file}:${a.line}`} className="mono break-all text-[0.8125rem] text-text-muted">
            {a.file}:{a.line}
          </li>
        ))}
      </ul>
      {long ? (
        <button
          type="button"
          aria-expanded={all}
          aria-label={all ? "Show fewer" : `Show all ${at.length} lines of this finding`}
          onClick={() => setAll(!all)}
          className="t-meta inline-flex min-h-11 items-center gap-1.5 hover:text-text-primary"
        >
          <ChevronRight className={`size-4 transition-transform ${all ? "rotate-90" : ""}`} aria-hidden />
          {all ? "Show fewer" : `Show all ${at.length} lines`}
        </button>
      ) : null}
    </div>
  )
}

function Finding({ f, live = true }: { f: FindingView; live?: boolean }) {
  const { run, busy } = useAct()
  const [rule, setRule] = useState<string | null>(null)
  const blocking = f.severity !== "low"
  return (
    <li className="py-4">
      <p className="t-meta flex flex-wrap items-center gap-x-2">
        <span className={`font-medium ${f.severity === "high" && f.state === "open" ? "broken" : "text-text-primary"}`}>{f.word}</span>
        <span aria-hidden className="text-text-muted">
          ·
        </span>
        <span>{f.kind}</span>
        <span aria-hidden className="text-text-muted">
          ·
        </span>
        <span className="mono break-all text-[0.8125rem]">
          {f.file}:{f.line}
        </span>
        {f.also.length ? (
          <span className="text-text-muted">
            · +{f.also.length} more {f.also.length === 1 ? "line" : "lines"}
          </span>
        ) : null}
        {f.state !== "open" ? (
          <>
            <span aria-hidden className="text-text-muted">
              ·
            </span>
            <span className="inline-flex items-center gap-1">
              <Check className="size-3.5" aria-hidden />
              {FINDING_STATE[f.state]}
            </span>
          </>
        ) : !live ? (
          <>
            <span aria-hidden className="text-text-muted">
              ·
            </span>
            <span>Left open at merge</span>
          </>
        ) : null}
        {f.round > 1 ? <span className="text-text-muted">· round {f.round}</span> : null}
      </p>
      <p className="mt-1.5 max-w-[72ch] text-[0.9375rem] leading-relaxed text-text-primary">{f.text}</p>
      {f.fix ? (
        <p className="t-body mt-1.5 max-w-[72ch]">
          <span className="text-text-muted">Fix: </span>
          {f.fix}
        </p>
      ) : null}
      {f.also.length ? <Where at={[{ file: f.file, line: f.line }, ...f.also]} /> : null}
      {f.was || f.suggestion ? (
        <div className="mt-3 grid gap-2">
          {f.was ? (
            <pre className="pre !max-h-40 opacity-75" aria-label="The line now">
              <span className="text-text-muted">now </span>
              {f.was}
            </pre>
          ) : null}
          {f.suggestion ? (
            <pre className="pre !max-h-56" aria-label="Suggested">
              <span className="text-text-muted">fix </span>
              {f.suggestion}
            </pre>
          ) : null}
        </div>
      ) : null}
      {f.state === "open" && live ? (
        <div className="mt-3 flex flex-wrap gap-2">
          <ActBtn size="sm" kind={blocking ? "default" : "ghost"} busy={busy({ action: "applyFinding", finding: f.id })} onClick={() => void run({ action: "applyFinding", finding: f.id })}>
            Fix it
          </ActBtn>
          <ActBtn size="sm" kind="ghost" onClick={() => void run({ action: "dismissFinding", finding: f.id })}>
            It is intended
          </ActBtn>
          <ActBtn size="sm" kind="ghost" onClick={() => setRule(rule === null ? f.rule : null)} aria-expanded={rule !== null}>
            Make it a rule
          </ActBtn>
        </div>
      ) : null}
      {rule !== null ? (
        <form
          className="mt-3 max-w-[64ch]"
          onSubmit={(e) => {
            e.preventDefault()
            void run({ action: "ruleFromFinding", finding: f.id, text: rule }).then((r) => {
              if (r?.ok) setRule(null)
            })
          }}
        >
          <label className="label" htmlFor={`rule-${f.id}`}>
            The rule, for every future review of this repo
          </label>
          <textarea id={`rule-${f.id}`} className="field" rows={2} value={rule} maxLength={2000} onChange={(e) => setRule(e.target.value)} />
          <div className="mt-2 flex gap-2">
            <ActBtn size="sm" kind="primary" type="submit" disabled={!rule.trim()}>
              Save rule
            </ActBtn>
            <Btn size="sm" kind="ghost" onClick={() => setRule(null)}>
              Cancel
            </Btn>
          </div>
        </form>
      ) : null}
    </li>
  )
}

// ── Changes ─────────────────────────────────────────────────────────────────
function Changes({ t }: { t: TicketDetail }) {
  const [open, setOpen] = useState(false)
  if (!t.files.length && !t.diff) return null
  const add = t.files.reduce((n, f) => n + f.add, 0),
    del = t.files.reduce((n, f) => n + f.del, 0)
  return (
    <Section
      title="Changes"
      aside={
        <span className="t-meta">
          {plural(t.files.length, "file")} ·{" "}
          <span className="mono">
            +{add} −{del}
          </span>
        </span>
      }
    >
      <ul className="rows">
        {t.files.map((f) => (
          <li key={f.path} className="flex items-baseline justify-between gap-4 py-2.5">
            <span className="mono min-w-0 truncate text-[0.875rem] text-text-primary" title={f.path}>
              {f.path}
            </span>
            <span className="t-small shrink-0 tnum">
              {f.findings && t.status !== "shipped" && t.status !== "declined" ? <span className={f.blocking ? "broken" : ""}>{plural(f.findings, "finding")} · </span> : null}
              <span className="mono">
                +{f.add} −{f.del}
              </span>
            </span>
          </li>
        ))}
      </ul>
      {t.diff ? (
        <div className="mt-4">
          <Btn kind="ghost" onClick={() => setOpen(!open)} aria-expanded={open}>
            {open ? "Hide the diff" : "Show the diff"}
          </Btn>
          {open ? <Diff text={t.diff.text} clipped={t.diff.clipped} /> : null}
        </div>
      ) : null}
    </Section>
  )
}

function Diff({ text, clipped }: { text: string; clipped: number }) {
  return (
    <div className="pre mt-3 !max-h-[40rem] !p-0" role="region" aria-label="Diff" tabIndex={0}>
      <div className="min-w-max py-3">
        {text.split("\n").map((l, i) => {
          const c =
            l.startsWith("+++") || l.startsWith("---") || l.startsWith("diff ") || l.startsWith("index ")
              ? "text-text-muted"
              : l.startsWith("@@")
                ? "text-text-muted bg-bg-elevated/60"
                : l.startsWith("+")
                  ? "text-text-primary bg-[#3fe08a]/[0.07]"
                  : l.startsWith("-")
                    ? "text-text-muted bg-white/[0.03] line-through decoration-text-muted/40"
                    : ""
          return (
            <div key={i} className={`whitespace-pre px-4 ${c}`}>
              {l || " "}
            </div>
          )
        })}
        {clipped ? <div className="px-4 pt-2 text-text-muted">{clipped.toLocaleString("en")} more characters not shown.</div> : null}
      </div>
    </div>
  )
}

// ── Agent activity ──────────────────────────────────────────────────────────
function Telemetry({ t }: { t: TicketDetail & Extra }) {
  const tel = t.telemetry
  const [open, setOpen] = useState(false)
  if (!tel) return null
  // One count of blocked commands: the guard's own decisions (listed under Steps) when the ticket has a trace.
  const blocked = t.trace ? t.trace.decisions.filter((d) => d.what === "guard deny").length : tel.denials
  return (
    <Section title="What the agents did">
      <p className="t-body">
        {plural(tel.toolCalls, "tool call")}, {tel.toolFailures ? <span className="broken">{tel.toolFailures} failed</span> : "none failed"}; {plural(blocked, "command")} blocked by the guard;{" "}
        {tel.apiErrors ? <span className="broken">{plural(tel.apiErrors, "API error")}</span> : "no API errors"}. {tel.modelMin} min thinking, {tel.toolMin} min in tools.
      </p>
      <Btn kind="ghost" className="mt-3" onClick={() => setOpen(!open)} aria-expanded={open}>
        {open ? "Hide details" : "Show tools and problems"}
      </Btn>
      {open ? (
        <div className="mt-4 grid gap-8 md:grid-cols-2">
          <div>
            <h3 className="t-group mb-2">Tools</h3>
            <ul className="rows">
              {tel.tools.map((x) => (
                <li key={x.tool} className="flex justify-between gap-3 py-2 text-[0.9375rem]">
                  <span>{x.tool}</span>
                  <span className="t-small tnum">
                    {x.calls} calls{x.failed ? `, ${x.failed} failed` : ""} · {x.totalSec}s
                  </span>
                </li>
              ))}
            </ul>
          </div>
          <div>
            <h3 className="t-group mb-2">Latest problems</h3>
            {tel.problems.length ? (
              <ul className="rows">
                {tel.problems.map((p, i) => (
                  <li key={i} className="py-2">
                    <p className="text-[0.9375rem]">
                      {p.tool ?? "API"} {p.what}
                      {p.kind ? ` during ${stepWord(p.kind).toLowerCase()}` : ""}
                    </p>
                    <p className="t-small">
                      {p.detail || "no detail"} · {ago(p.at)}
                    </p>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="t-body">None.</p>
            )}
          </div>
        </div>
      ) : null}
    </Section>
  )
}

// ── Facts, hint, goal ───────────────────────────────────────────────────────
function Facts({ t }: { t: TicketDetail & Extra }) {
  const snap = useSnapshot().data
  const { run } = useAct()
  const goals = (snap?.goalRows ?? []).filter((g) => g.project === t.app)
  const current = goals.find((g) => g.title === t.goal || t.goal?.startsWith(g.title))
  const row = (k: string, v: ReactNode) => (
    <div className="flex items-baseline justify-between gap-4 py-2.5">
      <dt className="t-meta">{k}</dt>
      <dd className="min-w-0 text-right text-[0.9375rem] text-text-primary">{v}</dd>
    </div>
  )
  return (
    <Section title="Facts">
      <dl className="rows">
        {row(
          "Cost",
          t.runs.length ? (
            <span className="tnum">
              {usd(t.runsUsd)}
              <span className="t-small block">{t.spent}, every step</span>
            </span>
          ) : (
            <span className="text-text-secondary">No runs yet</span>
          ),
        )}
        {t.trace?.ms ? row("Time", duration(t.trace.ms)) : null}
        {row("Filed", t.created ? `${age(t.created)} ago` : "–")}
        {row("Last change", t.updated ? `${age(t.updated)} ago` : "–")}
        {t.branch ? row("Branch", <span className="mono text-[0.8125rem]">{t.branch}</span>) : null}
        {t.pr
          ? row(
              "Pull request",
              <a href={t.pr.url} target="_blank" rel="noreferrer" className="text-[0.9375rem]">
                PR <span className="mono">{t.pr.pr}</span>
              </a>,
            )
          : null}
      </dl>
      <div className="mt-6">
        <label className="label" htmlFor="tk-goal">
          Goal
        </label>
        {goals.length ? (
          <select
            id="tk-goal"
            className="field"
            value={current?.id ?? ""}
            onChange={(e) => {
              if (e.target.value) void run({ action: "goal", id: t.id, goal: Number(e.target.value) })
            }}
          >
            {!current ? <option value="">{t.goal ? t.goal.slice(0, 60) : "No goal"}</option> : null}
            {goals.map((g) => (
              <option key={g.id} value={g.id}>
                {g.title.length > 70 ? `${g.title.slice(0, 70)}…` : g.title}
              </option>
            ))}
          </select>
        ) : (
          <p className="t-body">{t.goal ?? `${t.app} has no active goal.`}</p>
        )}
      </div>
      {t.runs.length ? (
        <details className="mt-6">
          <summary className="t-meta inline-flex items-center gap-1.5 hover:text-text-primary">
            <ChevronRight className="size-4" aria-hidden />
            Every run ({t.runs.length})
          </summary>
          <ul className="rows mt-2">
            {t.runs.map((r) => (
              <li key={r.id} className="py-2">
                <div className="flex justify-between gap-3">
                  <Mark state={r.ok ? "pass" : "fail"} word={stepWord(r.kind)} />
                  <span className="t-small tnum">
                    {r.minutes != null ? `${r.minutes} min` : ""}
                    {r.usd != null ? ` · ${usd(r.usd)}` : ""}
                  </span>
                </div>
                {r.reason ? <p className="t-small mt-0.5 clamp-2">{cleanNote(r.reason, 120)}</p> : null}
                <p className="t-small">
                  {r.model ?? ""} · {ago(r.at)}
                </p>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </Section>
  )
}

function Hint({ t }: { t: TicketDetail }) {
  const { run } = useAct()
  const [text, setText] = useState("")
  if (t.status === "shipped" || t.status === "declined") return null
  return (
    <Section title="Tell the builder">
      <form
        onSubmit={(e) => {
          e.preventDefault()
          void run({ action: "hint", id: t.id, text }).then((r) => {
            if (r?.ok) setText("")
          })
        }}
      >
        <label className="t-body mb-2 block" htmlFor="tk-hint">
          A hint for the next try: where to look, what to avoid.
        </label>
        <textarea
          id="tk-hint"
          className="field"
          rows={3}
          value={text}
          maxLength={2000}
          onChange={(e) => setText(e.target.value)}
          placeholder="For example: the flaky test is in auth.test.ts, skip the network call"
        />
        <ActBtn className="mt-3" type="submit" disabled={!text.trim()}>
          Send hint
        </ActBtn>
      </form>
    </Section>
  )
}
