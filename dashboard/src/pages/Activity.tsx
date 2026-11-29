// Activity: what happened, newest first, grouped by day, one row per ticket (its earlier steps fold under it).
// Today reads first; older days are dimmer. The morning summary sits on top, folded.
import { rowsByTicket } from "../../design/counts.ts"
import { Markdown } from "@dapplelight/signet-ui/components/markdown"
import { useQueryClient } from "@tanstack/react-query"
import { useMemo, useState, type ReactNode } from "react"
import { clock, cleanNote, dayName, plural, resultState } from "../../design/format.ts"
import { Btn, Empty, ErrorState, Mark, PageHeader, Rows, TicketLink } from "../components/ui.tsx"
import { get, useApi, type ActivityEvent, type ActivityPage } from "../lib/api.ts"
import { useParam } from "../lib/router.tsx"
import { refProject } from "../../design/projects.ts"
import { ProjectLink, useScope } from "../components/ProjectPicker.tsx"

const KINDS = [
  ["all", "Everything"],
  ["merges", "Merges"],
  ["reviews", "Reviews"],
  ["problems", "Problems"],
] as const
const SENT: Record<string, string> = { sent: "Sent", failed: "Could not be sent", "not-sent": "Not sent", waiting: "Not sent yet" }

export default function Activity() {
  const [kind, setKind] = useParam("kind", "all")
  const [hours, setHours] = useParam("since", "12")
  const scope = useScope()
  const mine = (e: ActivityEvent) => scope.has(refProject(e.ref))
  const since = useMemo(() => Date.now() - Number(hours) * 3_600_000, [hours]) // one anchor while the page is open, so Show older keeps its pages
  // a week or a month is calendar days on the server (the same 7 days as Home and Usage); 12 h and a day are rolling
  const path = `/api/activity?kind=${kind}&${hours === "168" ? "days=7" : hours === "744" ? "days=30" : `since=${Math.floor(since / 60_000) * 60_000}`}${scope.any ? `&p=${scope.list.join(",")}` : ""}`
  const q = useApi<ActivityPage>(path)
  const [older, setOlder] = useState<{ path: string; events: ActivityEvent[]; more: boolean }>({ path: "", events: [], more: true })
  const qc = useQueryClient()
  const [loading, setLoading] = useState(false)
  const p = q.data
  const extra = older.path === path ? older.events : []
  const events = [...(p?.events ?? []), ...extra].filter(mine)
  const more = older.path === path ? older.more : !!p?.more
  const loadMore = async () => {
    const last = events.at(-1)
    if (!last) return
    setLoading(true)
    try {
      const r = await qc.fetchQuery({ queryKey: [`${path}&before=${last.t}`], queryFn: () => get<ActivityPage>(`${path}&before=${last.t}`) })
      setOlder({ path, events: [...extra, ...r.events], more: r.more })
    } finally {
      setLoading(false)
    }
  }
  const win = hours === "12" ? "12 hours" : hours === "24" ? "day" : hours === "168" ? "week" : "month"

  const days = [...events.reduce((m, e) => m.set(dayName(e.t), [...(m.get(dayName(e.t)) ?? []), e]), new Map<string, ActivityEvent[]>())]
  return (
    <div>
      <PageHeader
        title="Activity"
        sub={
          !p
            ? undefined
            : scope.any
              ? `${plural(p.counts.all, "row")} in Everything: ${plural(p.headline.merged, "merge")}, ${plural(p.headline.sentBack, "pull request")} sent back by review, in the last ${win}.`
              : `${plural(p.headline.merged, "merge")}${p.headline.markedDone ? ` and ${p.headline.markedDone} marked done` : ""}, ${plural(p.headline.sentBack, "pull request")} sent back by review, ${plural(p.headline.retries, "retry", "retries")} in the last ${win}.`
        }
      />
      {p?.summary && !scope.any ? <Summary s={p.summary} /> : null}
      <div className="mb-8 flex flex-wrap items-center justify-between gap-4">
        <div className="tabs" role="tablist" aria-label="Show">
          {KINDS.map(([k, label]) => (
            <button key={k} type="button" role="tab" className="tab" aria-selected={kind === k} onClick={() => setKind(k)}>
              {label}
              {p ? <span className="count">{p.counts[k]}</span> : null /* the server counts the whole window in rows, one per ticket per day, as the list shows them */}
            </button>
          ))}
        </div>
        <label className="flex items-center gap-2 t-meta">
          From the last
          <select className="field !w-auto !py-1.5" value={hours} onChange={(e) => setHours(e.target.value)}>
            <option value="12">12 hours</option>
            <option value="24">day</option>
            <option value="168">week</option>
            <option value="744">month</option>
          </select>
        </label>
      </div>
      {q.isLoading ? (
        <Rows n={8} />
      ) : q.error ? (
        <ErrorState error={q.error} retry={() => void q.refetch()} />
      ) : !events.length ? (
        <Empty title={kind === "problems" ? "No problems in this window." : "Nothing happened in this window."}>Pick a longer window above to look further back.</Empty>
      ) : (
        <>
          {days.map(([day, es], i) => (
            <section key={day} className={`mb-10 ${i ? "[&_.text-text-primary]:text-text-secondary" : ""}`} aria-label={day}>
              <h2 className={`${i ? "t-group" : "t-section"} mb-2`}>{day}</h2>
              <ol className="rows">
                {byTicket(es).map((g) => (
                  <TicketEvents key={g[0].id} es={g} />
                ))}
              </ol>
            </section>
          ))}
          {more ? (
            <Btn onClick={() => void loadMore()} disabled={loading}>
              {loading ? "Loading…" : "Show older"}
            </Btn>
          ) : (
            <p className="t-small">That is everything in this window.</p>
          )}
        </>
      )}
    </div>
  )
}

const byTicket = rowsByTicket<ActivityEvent>

function TicketEvents({ es }: { es: ActivityEvent[] }) {
  const [open, setOpen] = useState(false)
  const rest = es.slice(1)
  return (
    <>
      <Event
        e={es[0]}
        more={
          rest.length ? (
            <>
              {" · "}
              <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="hover:text-text-primary">
                {open ? "hide" : plural(rest.length, "earlier step")}
              </button>
            </>
          ) : null
        }
      />
      {open ? rest.map((e) => <Event key={e.id} e={e} quiet />) : null}
    </>
  )
}

function Event({ e, more, quiet }: { e: ActivityEvent; more?: ReactNode; quiet?: boolean }) {
  const name = e.ticket ? (
    <TicketLink id={e.ticket} className="text-text-primary no-underline hover:underline">
      {e.title || e.ref}
    </TicketLink>
  ) : (
    <span className="text-text-primary">{e.title || e.ref}</span>
  )
  // "Merged X", "Passed X, round 1": the verb from the server's own line, the title as the link.
  const rest = e.title && e.text.includes(e.title) ? e.text.split(e.title) : null
  return (
    <li
      className={`grid grid-cols-[3.5rem_minmax(0,1fr)_auto] items-baseline gap-x-4 max-sm:grid-cols-[3rem_minmax(0,1fr)] ${quiet ? "!border-t-0 py-1.5 pl-6 text-sm [&_.text-text-primary]:text-text-secondary" : "py-3"}`}
    >
      <span className="mono text-[0.8125rem] text-text-muted">{clock(e.t)}</span>
      <p className="min-w-0 text-[0.9375rem] leading-snug text-text-secondary">
        <span className="font-medium text-text-primary">{e.role}</span>{" "}
        {rest ? (
          <>
            {rest[0].toLowerCase()}
            {name}
            {rest[1]}
          </>
        ) : (
          <>{e.text.charAt(0).toLowerCase() + e.text.slice(1)}</>
        )}
        {e.result.startsWith("Failed: ") ? (
          <span className="t-small block clamp-1" title={e.result.slice(8)}>
            {cleanNote(e.result.slice(8), 140)}
          </span>
        ) : null}
        <span className="t-small block">
          <ProjectLink project={refProject(e.ref)} />
          {e.pr ? (
            <>
              {" "}
              ·{" "}
              <a href={e.pr.url} target="_blank" rel="noreferrer" className="hover:text-text-primary">
                PR <span className="mono">{e.pr.num}</span>
              </a>
            </>
          ) : null}
          {more}
        </span>
      </p>
      <span className="font-medium max-sm:col-start-2">
        <Mark state={resultState(e.result, e.problem)} word={e.role === "You" && e.result === "Merged" ? "Done" : e.result.split(":")[0]} />
      </span>
    </li>
  )
}

function Summary({ s }: { s: NonNullable<ActivityPage["summary"]> }) {
  const [open, setOpen] = useState(false)
  const facts = [
    s.plan != null ? `${s.plan}% of the week used` : null,
    plural(s.runs, "run"),
    s.retried ? plural(s.retried, "retry", "retries") : null,
    s.main.reverts ? plural(s.main.reverts, "revert") : null,
    s.main.flakes ? plural(s.main.flakes, "flaky test") : null,
  ].filter(Boolean)
  return (
    <section className="mb-12 max-w-[72ch]" aria-labelledby="summary-h">
      <h2 id="summary-h" className="t-group">
        Morning summary
      </h2>
      <p className="mt-1 text-[0.9375rem] font-medium text-text-primary">
        {s.main.failingDeploys.length ? <span className="broken">Deploys failing: {s.main.failingDeploys.join(", ")}.</span> : `${facts.join(" · ")}.`}
      </p>
      <p className="t-small mt-1">
        {s.main.failingDeploys.length ? `${facts.join(" · ")} · ` : ""}
        {s.preview ? "Preview, not sent yet" : `${SENT[s.sent.state] ?? s.sent.state}${s.sent.to ? ` to ${s.sent.to}` : ""}`} ·{" "}
        <button type="button" className="underline underline-offset-4 hover:text-text-primary" onClick={() => setOpen(!open)} aria-expanded={open}>
          {open ? "Hide the summary" : "Read the summary"}
        </button>
      </p>
      {open && s.gates ? <p className="t-small mt-3">Checks on trial, counted but not yet blocking: {s.gates.replace(/^would have blocked:\s*/i, "")}</p> : null}
      {open ? (
        <div className="mt-3 rounded-xl bg-bg-surface p-5 text-[0.9375rem] leading-relaxed text-text-secondary [&_h2]:mb-2 [&_h2]:text-[1.0625rem] [&_h2]:font-semibold [&_h2]:text-text-primary [&_h3]:mt-4 [&_h3]:mb-1 [&_h3]:font-semibold [&_h3]:text-text-primary [&_li]:ml-5 [&_li]:list-disc [&_strong]:text-text-primary">
          <Markdown>{s.text}</Markdown>
        </div>
      ) : null}
    </section>
  )
}
