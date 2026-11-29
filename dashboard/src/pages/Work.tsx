// Work: the order builders take tickets in (with the week's stop line), the backlog, and ideas the team proposed.
import { ArrowDown, ArrowUp, ChevronRight, Search } from "lucide-react"
import { useMemo, useState, type ReactNode } from "react"
import { age, ageDays, plural } from "../../design/format.ts"
import { projectSets } from "../../design/projects.ts"
import { openByProject, sumOf } from "../../design/counts.ts"
import { ActBtn, Btn, Empty, ErrorState, Fold, PageHeader, Rows, TicketLink, useAct } from "../components/ui.tsx"
import { useSnapshot, type IdeaCard, type ParkedRow, type QueueRow, type Snapshot } from "../lib/api.ts"
import { useParam } from "../lib/router.tsx"
import { ProjectLink, useScope } from "../components/ProjectPicker.tsx"

const PAGE = 40
/** "Show the other 72" when one click shows them all; "Show 80 more (95 left)" when it does not. */
const moreWord = (total: number, shown: number) => {
  const left = total - shown,
    n = Math.min(PAGE * 2, left)
  return n === left ? `Show the other ${left}` : `Show ${n} more (${left} left)`
}

export default function Work() {
  const q = useSnapshot()
  const [picked, setTab] = useParam("tab", "")
  const scope = useScope()
  const s = q.data
  if (q.error && !s) return <ErrorState error={q.error} retry={() => void q.refetch()} />
  if (!s) return <Rows n={8} />
  const sets = projectSets(s)
  const visible = (p: string) => (scope.any ? scope.has(p) : !sets.paused.has(p) && !sets.test.has(p))
  const order = s.queue.order.filter((r) => visible(r.project)),
    parked = s.queue.parked.filter((r) => visible(r.project)),
    ideas = s.queue.ideas.filter((r) => visible(r.project))
  // The same open count as Team: queued, backlog, running and waiting on you, each ticket once (design/counts.ts).
  const open = sumOf(openByProject(s), visible)
  const tabs: [string, string, number][] = [
    ["queue", "Queue", order.length],
    ["backlog", "Backlog", parked.length],
    ["ideas", "Ideas", ideas.length],
  ]
  // With no tab in the URL, open the first one that has something in it.
  const tab = picked || (tabs.find(([, , n]) => n > 0)?.[0] ?? "queue")
  return (
    <div>
      <PageHeader
        title="Work"
        sub={`${plural(open, "open ticket")}: ${order.length} queued, ${parked.length} in the backlog${open - order.length - parked.length > 0 ? `, ${open - order.length - parked.length} running or waiting on you` : ""}. ${plural(ideas.length, "idea")} besides. Builders take the queue from the top.`}
      />
      <div className="tabs mb-8" role="tablist" aria-label="Work">
        {tabs.map(([k, label, n]) => (
          <button key={k} role="tab" type="button" className="tab" aria-selected={tab === k} onClick={() => setTab(k)}>
            {label}
            <span className="count">{n}</span>
          </button>
        ))}
      </div>
      <div role="tabpanel">{tab === "backlog" ? <Backlog rows={parked} s={s} visible={visible} /> : tab === "ideas" ? <Ideas rows={ideas} /> : <Queue rows={order} s={s} />}</div>
    </div>
  )
}

// ── Queue ───────────────────────────────────────────────────────────────────
function Queue({ rows, s }: { rows: QueueRow[]; s: Snapshot }) {
  const qp = s.queue
  const stop = rows.findIndex((r) => !r.fits)
  return (
    <section aria-label="Queue">
      <div className="mb-8 max-w-[70ch]">
        {qp.room != null ? (
          <p className="t-body">
            Queued work needs about <span className="text-text-primary">{Math.round(qp.queuedPct)}%</span> of the week. <span className="text-text-primary">{Math.round(qp.room)}%</span> is left before
            Dobby pauses new work at {qp.stopPct}%.
          </p>
        ) : (
          <p className="t-body">Queued work needs about {Math.round(qp.queuedPct)}% of the week.</p>
        )}
        {qp.places?.map((p) => (
          <p key={p} className="t-body mt-1">
            {p}
          </p>
        ))}
      </div>
      {rows.length ? (
        <ol className="rows">
          {rows.map((r, i) => (
            <QueueItem key={r.id} r={r} prev={rows[i - 1]} next2={rows[i + 2]} last={i === rows.length - 1} stopBefore={i === stop && stop > 0} />
          ))}
        </ol>
      ) : (
        <Empty title="The queue is empty.">Nothing waits for a builder. Queue a ticket from the backlog, or file a new one.</Empty>
      )}
    </section>
  )
}

function QueueItem({ r, prev, next2, last, stopBefore }: { r: QueueRow; prev?: QueueRow; next2?: QueueRow; last: boolean; stopBefore: boolean }) {
  const { run } = useAct()
  const waiting = r.waitsOn != null
  return (
    <>
      {stopBefore ? (
        <li className="!border-t-0 py-4">
          <div className="flex items-center gap-3">
            <span className="h-px flex-1 bg-destructive/60" />
            <span className="text-sm font-medium broken">The week runs out here: tickets below wait for the reset</span>
            <span className="h-px flex-1 bg-destructive/60" />
          </div>
        </li>
      ) : null}
      <li data-row tabIndex={0} className="row !grid-cols-[2rem_minmax(0,1fr)_auto] max-sm:!grid-cols-[2rem_minmax(0,1fr)]" aria-label={r.title}>
        <span className="tnum self-start pt-0.5 text-[0.875rem] text-text-muted">{r.n}</span>
        <div className="min-w-0">
          <TicketLink id={r.id} className="t-row block no-underline hover:underline">
            {r.title}
          </TicketLink>
          <p className="t-meta mt-1">
            <ProjectLink project={r.project} className="text-text-primary/90" />
            <Dot />
            <span className={r.running ? "font-medium text-text-primary" : waiting ? "" : ""}>
              {r.running ? (
                <span className="inline-flex items-center gap-1.5">
                  <span className="live-dot" aria-hidden />
                  Building
                </span>
              ) : (
                r.state
              )}
            </span>
            <Dot />
            Size {r.size}, about {r.running ? `${Math.round(r.leftPct)}% left` : `${r.estPct}% of the week`}
            {r.doneNote === "drafting" ? (
              <>
                <Dot />
                drafting its done-when line
              </>
            ) : !r.doneWhen ? (
              <>
                <Dot />
                <span className="text-text-muted">no done-when line</span>
              </>
            ) : null}
            <Dot />
            <span className="text-text-muted">filed {age(r.filed)} ago</span>
          </p>
        </div>
        {!r.running ? (
          <div className="flex items-center gap-1 max-sm:col-start-2 max-sm:mt-2">
            <ActBtn
              size="sm"
              kind="ghost"
              className="btn-icon"
              aria-label={`Move ${r.title} up`}
              disabled={!prev || prev.running}
              onClick={() => prev && void run({ action: "reorder", id: r.id, before: prev.id }, { quiet: true })}
            >
              <ArrowUp className="size-4" aria-hidden />
            </ActBtn>
            <ActBtn
              size="sm"
              kind="ghost"
              className="btn-icon"
              aria-label={`Move ${r.title} down`}
              disabled={last}
              onClick={() => void run({ action: "reorder", id: r.id, before: next2?.id ?? null }, { quiet: true })}
            >
              <ArrowDown className="size-4" aria-hidden />
            </ActBtn>
            <ActBtn size="sm" kind="ghost" onClick={() => void run({ action: "unqueue", id: r.id })}>
              Back to backlog
            </ActBtn>
          </div>
        ) : null}
      </li>
    </>
  )
}
const Dot = () => (
  <span className="mx-1.5 text-text-muted" aria-hidden>
    ·
  </span>
)

// ── Backlog ─────────────────────────────────────────────────────────────────
function Backlog({ rows, s, visible }: { rows: ParkedRow[]; s: Snapshot; visible: (p: string) => boolean }) {
  const [term, setTerm] = useState("")
  const [shown, setShown] = useState(PAGE)
  const picks = ((s.queue as { next?: { id: number; title: string; app: string; since: string }[] }).next ?? []).filter((r) => visible(r.app)).slice(0, 5)
  // The picks are the page's primary action; the full list leaves them out so nothing shows twice.
  const picked = new Set(term.trim() ? [] : picks.map((r) => r.id))
  const list = useMemo(
    () => (term.trim() ? rows.filter((r) => r.title.toLowerCase().includes(term.toLowerCase()) || String(r.id) === term.replace("#", "")) : rows.filter((r) => !picked.has(r.id))),
    [rows, term, picks.length],
  ) // eslint-disable-line react-hooks/exhaustive-deps
  const buckets = ((s.queue as { backlog?: { app: string; total: number; buckets: Record<string, number> }[] }).backlog ?? []).filter((b) => visible(b.app))
  return (
    <section aria-label="Backlog">
      {picks.length && !term ? (
        <div className="mb-12">
          <h2 className="t-section mb-1">Dobby's next picks</h2>
          <p className="t-body mb-3">
            What the Engineering Manager would queue first, by goal and priority.
            {(s.queue as unknown as { ownerOnly?: number }).ownerOnly ? ` ${plural((s.queue as unknown as { ownerOnly: number }).ownerOnly, "ticket")} marked for you are left out.` : ""}
          </p>
          <ul className="rows">
            {picks.map((r, i) => (
              <BacklogItem key={r.id} pick={i === 0} r={{ id: r.id, title: r.title, project: r.app, age: r.since }} />
            ))}
          </ul>
        </div>
      ) : null}
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <h2 className="t-section">
          {picks.length && !term ? "The rest of the backlog" : "Everything in the backlog"}
          <span className="tnum ml-2.5 font-normal text-text-muted">{list.length}</span>
        </h2>
        <label className="relative w-full max-w-xs">
          <span className="sr-only">Search the backlog</span>
          <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-text-muted" aria-hidden />
          <input
            className="field !pl-9"
            type="search"
            placeholder="Search titles"
            value={term}
            onChange={(e) => {
              setTerm(e.target.value)
              setShown(PAGE)
            }}
          />
        </label>
      </div>
      {list.length && (term || groupBacklog(list, buckets.length > 1).length < 2) ? (
        <>
          <ul className="rows">
            {list.slice(0, shown).map((r) => (
              <BacklogItem key={r.id} r={r} />
            ))}
          </ul>
          {list.length > shown ? (
            <Btn kind="ghost" className="mt-4" onClick={() => setShown(shown + PAGE * 2)}>
              {moreWord(list.length, shown)}
            </Btn>
          ) : null}
        </>
      ) : list.length ? (
        <div className="rows">
          {groupBacklog(list, buckets.length > 1).map((g, i) => (
            <BacklogGroup key={g.key} g={g} open={i === 0} />
          ))}
        </div>
      ) : term ? (
        <Empty title={`No backlog ticket matches “${term}”.`}>Search every ticket, shipped ones too, with ⌘K.</Empty>
      ) : (
        <Empty title="The backlog is empty.">Tickets agents file, and ones you send back from the queue, wait here.</Empty>
      )}
    </section>
  )
}

type Group = { key: string; label: string; rows: ParkedRow[]; strip: string; old: number }
/** Several projects: one group each, biggest first. One project: by the goal word before " · " ("After launch"), the rest as "No goal". */
function groupBacklog(rows: ParkedRow[], byProject: boolean): Group[] {
  const m = new Map<string, ParkedRow[]>()
  for (const r of rows) {
    const k = byProject ? r.project : r.title.includes(" · ") ? r.title.split(" · ")[0] : ""
    m.set(k, [...(m.get(k) ?? []), r])
  }
  return [...m]
    .map(([k, rs]) => ({ key: k || "-", label: k || "No goal", rows: rs, strip: byProject || !k ? "" : `${k} · `, old: rs.filter((r) => ageDays(r.age) > 7).length }))
    .sort((a, b) => (a.key === "-" ? 1 : b.key === "-" ? -1 : b.rows.length - a.rows.length))
}

function BacklogGroup({ g, open: start }: { g: Group; open?: boolean }) {
  const [open, setOpen] = useState(!!start)
  const [shown, setShown] = useState(10)
  return (
    <div>
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="row row-link w-[calc(100%+1.5rem)] text-left" data-row>
        <span className="t-row flex min-w-0 items-center gap-2">
          <ChevronRight className={`size-4 shrink-0 text-text-muted transition-transform ${open ? "rotate-90" : ""}`} aria-hidden />
          {g.label}
        </span>
        <span className="t-meta tnum">
          {plural(g.rows.length, "ticket")}
          {g.old ? <span className="text-text-muted">, {g.old} over a week</span> : null}
        </span>
      </button>
      {open ? (
        <div className="mb-4 pl-6">
          <ul className="rows">
            {g.rows.slice(0, shown).map((r) => (
              <BacklogItem key={r.id} r={g.strip && r.title.startsWith(g.strip) ? { ...r, title: r.title.slice(g.strip.length) } : r} />
            ))}
          </ul>
          {g.rows.length > shown ? (
            <Btn kind="ghost" size="sm" className="mt-3" onClick={() => setShown(shown + PAGE * 2)}>
              {moreWord(g.rows.length, shown)}
            </Btn>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

const SIZE_WORD: Record<string, string> = { XS: "Tiny", S: "Small", M: "Medium", L: "Large", XL: "Huge" }

/** A backlog ticket. A pick has a green Queue it; in the full list the button shows on hover or focus (always on touch). */
function BacklogItem({ r, pick }: { r: { id: number; title: string; project: string; age: string; size?: string; estPct?: number }; pick?: boolean }) {
  const { run, busy } = useAct()
  return (
    <li data-row tabIndex={0} className="row reveal-row" aria-label={r.title}>
      <div className="min-w-0">
        <TicketLink id={r.id} className="block text-[0.9375rem] font-medium leading-snug text-text-primary no-underline hover:underline">
          {r.title}
        </TicketLink>
        <p className="t-small mt-0.5">
          <ProjectLink project={r.project} />
          {r.size ? (
            <>
              {" "}
              · <span title={`About ${r.estPct}% of a week's plan`}>{SIZE_WORD[r.size] ?? r.size}</span>
            </>
          ) : (
            ""
          )}{" "}
          · {age(r.age)} old
        </p>
      </div>
      <ActBtn
        size="sm"
        kind={pick ? "primary" : "default"}
        className={pick === undefined ? "reveal" : ""}
        data-key="q"
        busy={busy({ action: "queue", ticket: r.id })}
        onClick={() => void run({ action: "queue", ticket: r.id })}
      >
        Queue it
      </ActBtn>
    </li>
  )
}

// ── Ideas ───────────────────────────────────────────────────────────────────
const LENS: Record<string, string> = { problem: "a user problem", growth: "growth", quality: "quality", risk: "a risk" }
const SOURCE: Record<string, string> = { pm: "Product Manager", lead: "Engineering Manager", scout: "Coach", owner: "you" }
function Ideas({ rows }: { rows: IdeaCard[] }) {
  const [shown, setShown] = useState(PAGE / 2)
  if (!rows.length) return <Empty title="No ideas waiting.">The Product Manager and Engineering Manager propose ideas here while planning runs.</Empty>
  return (
    <section aria-label="Ideas">
      <p className="t-body mb-6 max-w-[70ch]">Best first, by the team's own score. Make one a ticket and it goes into the queue; drop it and it is gone for good after 8 seconds.</p>
      <ul className="rows">
        {rows.slice(0, shown).map((i) => (
          <Idea key={i.id} i={i} />
        ))}
      </ul>
      {rows.length > shown ? (
        <Btn kind="ghost" className="mt-4" onClick={() => setShown(shown + PAGE)}>
          Show more ({rows.length - shown} left)
        </Btn>
      ) : null}
    </section>
  )
}

function Idea({ i }: { i: IdeaCard }) {
  const { run, busy } = useAct()
  const meta: ReactNode[] = [<ProjectLink key="p" project={i.project} />, i.source === "owner" ? "from you" : `from the ${SOURCE[i.source] ?? i.source}`]
  if (i.lens) meta.push(`about ${LENS[i.lens] ?? i.lens}`)
  if (i.size) meta.push(`size ${i.size}`)
  return (
    <li data-row tabIndex={0} className="row items-start" aria-label={i.title}>
      <div className="min-w-0">
        <p className="t-row">{i.title}</p>
        <p className="t-small mt-1">
          {meta.map((m, k) => (
            <span key={k}>
              {k ? " · " : ""}
              {m}
            </span>
          ))}
          {i.score != null ? (
            <>
              {" "}
              · score <span className="mono">{i.score}</span>
            </>
          ) : null}
        </p>
        {i.why ? (
          <div className="mt-2 max-w-[72ch]">
            <WhyText text={i.why} />
          </div>
        ) : null}
      </div>
      <div className="flex gap-2 max-sm:mt-2">
        <ActBtn size="sm" kind="ghost" onClick={() => void run({ action: "dismissIdea", idea: i.id })}>
          Drop
        </ActBtn>
        <ActBtn size="sm" busy={busy({ action: "makeTicket", idea: i.id })} onClick={() => void run({ action: "makeTicket", idea: i.id })}>
          Make a ticket
        </ActBtn>
      </div>
    </li>
  )
}
function WhyText({ text }: { text: string }) {
  const first = text.match(/^.*?[.!?](?=\s|$)/)?.[0] ?? text
  return first.length < text.length ? <Fold summary={first} full={text} label="Read why" mono={false} /> : <p className="t-body">{text}</p>
}
