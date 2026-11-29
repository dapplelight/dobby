// Home: a calm overview. What needs you, what is running, what shipped. Paused projects and parked items (waited over inbox.staleDays) fold away.
import { ArrowUpRight, ChevronRight } from "lucide-react"
import { useState } from "react"
import { cleanNote, age, plural, until, ago, usd, goalName, modelWeek, planSource, planUnknown, shortPaths } from "../../design/format.ts"
import { groupInbox, OFFER_KEYS, OFFER_WORDS, type InboxGroup } from "../../design/inbox.ts"
import { pauses, projectSets, resumeBody, scopeWords, refProject } from "../../design/projects.ts"
import { ActBtn, Btn, CopyCmd, Confirm, Empty, ErrorState, Fold, Mark, Meter, PageHeader, Rows, Section, TicketLink, useAct } from "../components/ui.tsx"
import { retryHelps } from "../../design/ticket.ts"
import { shippedDays, shippedTotal } from "../../design/counts.ts"
import { ProjectLink, useScoped, type useScope } from "../components/ProjectPicker.tsx"
import { useApi, type ActivityPage, type InboxRow, type Limits, type Snapshot, type SpendPage } from "../lib/api.ts"
import { Link, navigate, withProject } from "../lib/router.tsx"
import { setUi } from "../lib/ui-store.ts"

export function Home() {
  const q = useScoped()
  const scope = q.scope,
    project = scope.one // one project: its overview; several: the combined view limited to them
  const welcome = useApi<{ needed: boolean; root: string; repos: { name: string; path: string; added: boolean }[]; leaves: string[] }>("/api/welcome")
  const s = q.data
  if (q.error && !s) return <ErrorState error={q.error} retry={() => void q.refetch()} />
  if (!s) return <HomeSkeleton />
  if (welcome.data?.needed) return <Welcome w={welcome.data} />
  const sets = projectSets(s)
  const inbox = groupInbox(s, sets.paused)
  const building = s.working.length,
    queued = s.queue.order.filter((r) => !r.running).length
  return (
    <div>
      <PageHeader
        title={inbox.count ? `${plural(inbox.count, "thing needs", "things need")} you` : "Nothing needs you"}
        sub={
          <>
            {building ? `Building ${plural(building, "ticket")}` : "Nothing is building"}
            {queued ? `, ${queued} queued` : ""}.{shippedTotal(shippedDays(s, scope.list)) ? ` ${plural(shippedTotal(shippedDays(s, scope.list)), "ticket")} shipped in the last ${s.days} days.` : ""}
            {project && sets.paused.has(project) ? " This project is paused." : ""}
            <PlanAlert limits={s.limits} />
          </>
        }
      />
      <div className="grid gap-x-16 gap-y-2 xl:grid-cols-[minmax(0,1fr)_18rem]">
        <div className="min-w-0">
          <NeedsYou inbox={inbox} scoped={!!project} />
          <Shipped s={s} scope={scope} />
        </div>
        <aside className="min-w-0 self-start rounded-xl border border-border-subtle bg-bg-surface/40 px-5 py-1 [&>section]:mb-0 [&>section]:border-t [&>section]:border-border-subtle [&>section]:py-5 [&>section:first-child]:border-t-0">
          <SetupChecklist setup={s.setup} />
          {s.working.length ? <Running s={s} scoped={!!project} /> : null}
          {scope.any ? <ProjectGoals s={s} /> : null}
          {scope.any ? <ProjectShare scope={scope} /> : null}
          <Plan limits={s.limits} />
          {s.working.length ? null : <Running s={s} scoped={!!project} />}
          <Experiments list={s.experiments} />
          {scope.any ? null : <Paused s={s} />}
          {scope.any ? null : <Health s={s} />}
        </aside>
      </div>
    </div>
  )
}

/** The live setup checklist an onboarding agent fills in (dobby_setup_progress). Read-only; nothing while no setup is in progress. */
const MARKS = { completed: ["pass", "Done"], active: ["run", "Working"], waiting: ["wait", "Waiting on you"], skipped: ["wait", "Skipped"], failed: ["fail", "Failed"] } as const
function SetupChecklist({ setup }: { setup: Snapshot["setup"] | undefined }) {
  if (!setup) return null
  const cur = setup.stages.findLastIndex((x) => x.status === "active" || x.status === "waiting")
  return (
    <Section quiet title="Setup" id="setup" count={`${setup.done} of ${setup.of}`}>
      <ol className="rows" aria-label="Setup checklist">
        {setup.stages.map((x, i) => (
          <li key={x.stage} className="py-2.5" aria-current={i === cur ? "step" : undefined}>
            <div className="flex flex-wrap items-center justify-between gap-x-3">
              <span className={`text-[0.9375rem] ${x.status ? "text-text-primary" : "text-text-muted"}`}>{x.label}</span>
              {x.status ? <Mark state={MARKS[x.status][0]} word={MARKS[x.status][1]} /> : null}
            </div>
            {x.note ? <p className="t-small break-words">{x.note}</p> : null}
          </li>
        ))}
      </ol>
    </Section>
  )
}

/** Running experiments: the arms, the tickets in each, and the headline metric's difference from the first arm. Nothing when none run. */
function Experiments({ list }: { list: Snapshot["experiments"] | undefined }) {
  if (!list?.length) return null
  return (
    <Section quiet title="Experiments" id="experiments">
      <ul className="space-y-3">
        {list.map((e) => (
          <li key={e.name} className="text-[0.9375rem]">
            <div className="text-text-primary">{e.name}</div>
            <div className="t-small">{e.arms.map((a) => `${a.name} ${plural(a.tickets, "ticket")}${a.stopped ? " (stopped)" : ""}`).join(", ")}</div>
            <div className="t-small tnum">
              {e.headline
                ? `${e.headline.metric}${e.headline.unit ? ` (${e.headline.unit})` : ""}: ${e.headline.diffs.map((d) => `${d.arm} − ${e.arms[0].name} ${d.text}`).join(", ")}`
                : "No headline number yet."}
            </div>
          </li>
        ))}
      </ul>
    </Section>
  )
}

function HomeSkeleton() {
  return (
    <div>
      <div className="skeleton mb-3 h-9 w-72" />
      <div className="skeleton mb-14 h-5 w-96 max-w-full" />
      <Rows n={6} />
    </div>
  )
}

// ── Needs you ───────────────────────────────────────────────────────────────
function NeedsYou({ inbox, scoped }: { inbox: ReturnType<typeof groupInbox>; scoped: boolean }) {
  const empty = !inbox.count
  return (
    <section className="mb-14" aria-label="Needs you">
      {empty ? (
        <Empty title="You are clear.">
          Dobby asks here when a merge, a deploy, a question or a stuck ticket needs you.{" "}
          <button type="button" className="underline underline-offset-4 hover:text-text-primary" onClick={() => setUi({ newTicket: {} })}>
            File a ticket
          </button>{" "}
          to give it more work.
        </Empty>
      ) : null}
      {inbox.top.map((g) => (
        <Group key={g.key} g={g} scoped={scoped} />
      ))}
      {inbox.stuck.length ? (
        <div className="mt-2">
          <h2 className="t-section mb-1">
            Stuck<span className="tnum ml-2.5 font-normal text-text-muted">{inbox.stuck.reduce((n, g) => n + g.rows.length, 0)}</span>
          </h2>
          <p className="t-body mb-4">Grouped by why. Open a group to retry, decline or take over each ticket.</p>
          <div className="rows">
            {inbox.stuck.map((g, i) => (
              <StuckGroup key={g.key} g={g} scoped={scoped} open={i === 0 && inbox.stuck.length <= 2} />
            ))}
          </div>
        </div>
      ) : null}
      {inbox.parkedRows.length || inbox.pausedRows.length ? (
        <div className="mt-10 space-y-3">
          {inbox.parkedRows.length ? (
            <FoldList label={`${plural(inbox.parkedRows.length, "parked item")}, untouched for over ${inbox.staleDays} days`} rows={inbox.parkedRows} scoped={scoped} />
          ) : null}
          {inbox.pausedRows.length ? (
            <FoldList
              label={scoped ? `${plural(inbox.pausedRows.length, "item")} waiting while this project is paused` : `${plural(inbox.pausedRows.length, "item")} waiting in paused projects`}
              rows={inbox.pausedRows}
              scoped={scoped}
            />
          ) : null}
        </div>
      ) : null}
    </section>
  )
}

function Group({ g, scoped }: { g: InboxGroup; scoped: boolean }) {
  return (
    <div className="mb-10">
      <h2 className="t-section mb-2">
        {g.title}
        <span className="tnum ml-2.5 font-normal text-text-muted">{g.rows.length}</span>
      </h2>
      <div className="rows">
        {g.rows.map((r) => (
          <InboxItem key={r.key} r={r} scoped={scoped} />
        ))}
      </div>
    </div>
  )
}

function StuckGroup({ g, open: start, scoped }: { g: InboxGroup; open?: boolean; scoped: boolean }) {
  const [open, setOpen] = useState(!!start)
  return (
    <div>
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="row row-link w-[calc(100%+1.5rem)] text-left" data-row>
        <span className="min-w-0">
          <span className="t-row flex items-center gap-2">
            <ChevronRight className={`size-4 shrink-0 text-text-muted transition-transform ${open ? "rotate-90" : ""}`} aria-hidden />
            {g.title}
          </span>
          {g.hint ? <span className="t-meta mt-0.5 block pl-6">{g.hint}</span> : null}
        </span>
        <span className="t-meta tnum max-sm:pl-6">{plural(g.rows.length, "ticket")}</span>
      </button>
      {open ? (
        <div className="rows mb-3 pl-6">
          {g.rows.map((r) => (
            <InboxItem key={r.key} r={r} compact scoped={scoped} />
          ))}
        </div>
      ) : null}
    </div>
  )
}

function FoldList({ label, rows, scoped }: { label: string; rows: InboxRow[]; scoped: boolean }) {
  const [open, setOpen] = useState(false)
  return (
    <div>
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="flex items-center gap-2 text-[0.9375rem] font-medium text-text-secondary hover:text-text-primary">
        <ChevronRight className={`size-4 transition-transform ${open ? "rotate-90" : ""}`} aria-hidden />
        {label}
      </button>
      {open ? (
        <div className="rows mt-2 pl-6 opacity-80">
          {rows.map((r) => (
            <InboxItem key={r.key} r={r} compact scoped={scoped} />
          ))}
        </div>
      ) : null}
    </div>
  )
}

/** One thing that waits: the title, one plain sentence, and its actions. The question or the full failure folds away. */
function InboxItem({ r, compact, scoped }: { r: InboxRow; compact?: boolean; scoped?: boolean }) {
  const { run, busy } = useAct()
  const [answering, setAnswering] = useState(false)
  const [confirming, setConfirming] = useState<string | null>(null)
  const [text, setText] = useState("")
  const body = (action: string) => (action === "deploy" || action === "mergeRevert" || action === "confirm" ? { action, project: r.project } : { action, id: r.id })
  const primary = r.offers[0]
  const parked = r.offers.length === 1 && primary === "unpark" // a row in the Parked fold: Bring back is its only offer
  const twice = primary === "editTicket" // blocked twice for the same reason: Edit ticket or Decline, never Retry
  const beforeBuild = r.status.startsWith("Needs you before a build:") // triage.needsPerson enforce
  const status = r.kind === "deploy" || r.kind === "confirm" ? r.status : cleanNote(r.status, twice ? 140 : 160) || r.status
  const open = () => {
    if (r.id) navigate(`/t/${r.id}`)
  }
  const repeats = Number(/Failed (\d+) times/.exec(r.status)?.[1] ?? 0)
  const press = (o: string) => {
    if (o === "answer") return setAnswering(!answering)
    if (o === "editTicket") return navigate(`/t/${r.id}?edit=1`)
    if (o === "takeOver") return setConfirming(o)
    if (r.kind === "deploy" && repeats >= 3 && o !== "dismiss") return setConfirming(o) // a retry that has failed again and again is a choice, not a reflex
    void run(body(o))
  }
  return (
    <div
      data-row
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === "Enter" && e.target === e.currentTarget) open()
      }}
      className="row group"
      aria-label={r.title}
    >
      <div className="min-w-0">
        {r.id ? (
          <TicketLink id={r.id} className={`${compact ? "text-[0.9375rem] font-medium" : "t-row"} block no-underline hover:underline`}>
            {r.title}
          </TicketLink>
        ) : (
          <span className="t-row block">{r.title}</span>
        )}
        <p className={`t-meta mt-1 ${r.warn ? "" : ""}`}>
          {scoped ? null : (
            <>
              <ProjectLink project={r.project} className="text-text-primary/90" />
              <span className="mx-1.5 text-text-muted" aria-hidden>
                ·
              </span>
            </>
          )}
          <span className={r.kind === "deploy" ? "broken" : ""}>{status}</span>
          {r.age ? (
            <>
              <span className="mx-1.5 text-text-muted" aria-hidden>
                ·
              </span>
              <span className="text-text-muted">{age(r.age)}</span>
            </>
          ) : null}
        </p>
        {r.kind === "merge" && r.checks.length ? <Checks r={r} /> : null}
        {r.kind === "deploy" && r.detail ? (
          <div className="mt-1 max-w-[70ch]">
            <p className="t-meta">{cleanNote(r.detail, 140)}</p>
            {cleanNote(r.detail, 140) !== r.detail.trim() ? <Fold full={shortPaths(r.detail)} label="Show what happened" mono /> : null}
          </div>
        ) : null}
        {r.kind === "deploy" && !r.detail ? (
          <p className="t-small mt-1 max-w-[70ch]">
            {
              <>
                No reason was recorded here. The full error is in the deploy card in your chat channel, or run <code className="mono">dobby deploy {r.project}</code> in a terminal to watch it.
              </>
            }
          </p>
        ) : null}
        {answering ? (
          <form
            className="mt-4 max-w-[64ch]"
            onSubmit={(e) => {
              e.preventDefault()
              if (text.trim())
                void run({ action: "answer", id: r.id, text }).then((x) => {
                  if (x?.ok) {
                    setAnswering(false)
                    setText("")
                  }
                })
            }}
          >
            {r.detail ? <div className="prose-plain mb-4 rounded-lg bg-bg-surface p-4">{r.detail}</div> : null}
            <label className="label" htmlFor={`ans-${r.key}`}>
              Your answer
            </label>
            <textarea
              id={`ans-${r.key}`}
              className="field"
              autoFocus
              value={text}
              onChange={(e) => setText(e.target.value)}
              maxLength={2000}
              onKeyDown={(e) => {
                if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) e.currentTarget.form?.requestSubmit()
              }}
              placeholder={beforeBuild ? "Dobby reads this, then builds." : "Dobby reads this and builds again."}
            />
            <div className="mt-3 flex gap-2">
              <ActBtn kind="primary" type="submit" busy={busy({ action: "answer", id: r.id, text })}>
                Send answer
              </ActBtn>
              <Btn kind="ghost" onClick={() => setAnswering(false)}>
                Cancel
              </Btn>
              <span className="t-small self-center max-sm:hidden">⌘ Enter sends</span>
            </div>
          </form>
        ) : r.kind === "decide" && r.detail ? (
          <div className="mt-1">
            <Fold full={shortPaths(r.detail)} label="Show what happened" mono={false} />
          </div>
        ) : null}
        {confirming ? (
          <Confirm
            size="sm"
            text={confirming === "takeOver" ? "Dobby pauses this ticket and leaves its branch to you." : `This failed ${repeats} times in a row with nothing changed. Retry anyway?`}
            yes={confirming === "takeOver" ? "Take over" : "Retry anyway"}
            onYes={() => {
              const o = confirming
              setConfirming(null)
              void run(body(o))
            }}
            onNo={() => setConfirming(null)}
          />
        ) : null}
      </div>
      {parked ? (
        <div className="flex flex-wrap items-center gap-2 max-sm:mt-2">
          <ActBtn size="sm" kind="ghost" busy={busy(body("unpark"))} onClick={() => press("unpark")} aria-label={`Bring back ${r.title}`}>
            {OFFER_WORDS.unpark}
          </ActBtn>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2 max-sm:mt-2">
          {r.kind === "deploy" && !r.detail ? <CopyCmd cmd={`dobby deploy ${r.project}`} /> : null}
          {r.kind === "deploy" && / #\d+$/.test(r.ref) ? (
            <Link to={`/t/${r.ref.split(" #")[1]}`} className="btn btn-ghost btn-sm">
              See log
            </Link>
          ) : null}
          {r.url ? (
            <a href={r.url} target="_blank" rel="noreferrer" className="btn btn-ghost btn-sm" aria-label={`Pull request for ${r.title} on GitHub`}>
              PR <ArrowUpRight className="size-3.5" aria-hidden />
            </a>
          ) : null}
          {r.offers
            .slice(1)
            .filter((o) => o !== "allowRound" || !compact)
            .map((o) => (
              <ActBtn key={o} size="sm" kind="ghost" data-key={OFFER_KEYS[o]} busy={busy(body(o))} onClick={() => press(o)}>
                {OFFER_WORDS[o] ?? o}
              </ActBtn>
            ))}
          {primary ? (
            <ActBtn
              size="sm"
              kind={(r.kind === "deploy" || primary === "retry") && !retryHelps(`${r.status} ${r.detail ?? ""}`, repeats) ? "default" : "primary"}
              data-key={OFFER_KEYS[primary]}
              busy={busy(body(primary))}
              onClick={() => press(primary)}
              aria-expanded={primary === "answer" ? answering : undefined}
            >
              {primary === "budgetMore" || primary === "splitRest" ? OFFER_WORDS[primary] : r.primary || OFFER_WORDS[primary]}
            </ActBtn>
          ) : null}
        </div>
      )}
    </div>
  )
}

/** The five checks as words: "Tests, types, lint, Tester and review passed" or which one did not. */
function Checks({ r }: { r: InboxRow }) {
  const failed = r.checks.filter((c) => c.state === "fail").map((c) => c.name),
    waiting = r.checks.filter((c) => c.state === "wait").map((c) => c.name)
  const words = failed.length ? `${failed.join(", ")} failed` : waiting.length ? `Waiting on ${waiting.join(", ").toLowerCase()}` : "All checks and the review passed"
  return (
    <p className={`t-meta mt-1 ${failed.length ? "broken" : ""}`}>
      {words}
      {r.diff ? (
        <span className="text-text-muted">
          {" "}
          · {plural(r.diff.files, "file")},{" "}
          <span className="mono">
            +{r.diff.add} −{r.diff.del}
          </span>
        </span>
      ) : null}
    </p>
  )
}

/** Scoped Home: this project's goals, overdue then closest to done. */
function ProjectGoals({ s }: { s: Snapshot }) {
  const gs = s.goalRows
    .filter((g) => g.total > g.done)
    .sort((a, b) => Number(b.late) - Number(a.late) || b.done / b.total - a.done / a.total)
    .slice(0, 3)
  if (!gs.length) return null
  return (
    <Section
      quiet
      title="Goals"
      aside={
        <Link to={withProject("/goals")} className="t-small hover:text-text-primary">
          All goals
        </Link>
      }
    >
      <ul className="space-y-4">
        {gs.map((g) => (
          <li key={g.id}>
            <p className="clamp-2 text-[0.9375rem] leading-snug text-text-primary">{goalName(g.title)}</p>
            <div className="mt-1.5 flex items-center gap-3">
              <span className="h-1.5 flex-1 rounded-full bg-bg-elevated">
                <span className="block h-1.5 rounded-full bg-text-secondary" style={{ width: `${(g.done / g.total) * 100}%` }} />
              </span>
              <span className="tnum text-[0.8125rem] text-text-muted">
                {g.done} of {g.total}
              </span>
            </div>
            {g.late ? <p className="mt-1 text-[0.8125rem] font-medium broken">{g.status || "Overdue"}</p> : null}
          </li>
        ))}
      </ul>
    </Section>
  )
}

/** Scoped Home: the chosen projects' share of the week. */
function ProjectShare({ scope }: { scope: ReturnType<typeof useScope> }) {
  const sp = useApi<SpendPage>("/api/spend")
  if (!sp.data) return null
  const rows = sp.data.projects.filter((r) => scope.has(r.name))
  const usdSum = rows.reduce((t, r) => t + r.usd, 0),
    pctSum = rows.reduce((t, r) => t + r.pct, 0)
  return (
    <Section quiet title={`${scope.label}, this week`}>
      {/* no plan week reported yet: dollars, as Usage shows them, never a percentage of nothing */}
      <p className="t-meta">
        <span className="tnum font-semibold text-text-primary">{sp.data.mode === "apiKey" || sp.data.resetsAt == null ? usd(usdSum) : `${Math.round(pctSum * 10) / 10}%`}</span>{" "}
        {sp.data.mode === "apiKey" ? "of the budget" : sp.data.resetsAt == null ? "if billed per use" : "of the plan"}
        {scope.one && rows[0] ? ` · ${rows[0].countWord}` : ""}
      </p>
    </Section>
  )
}

// ── Running ─────────────────────────────────────────────────────────────────
function Running({ s, scoped }: { s: Snapshot; scoped: boolean }) {
  const next = s.queue.order.filter((r) => !r.running).slice(0, 3)
  const more = s.queue.order.filter((r) => !r.running).length - next.length
  return (
    <Section quiet title={s.working.length ? `Running now · ${s.working.length}` : "Running now"}>
      {s.working.length ? (
        <ul className="space-y-5">
          {s.working.map((w) => (
            <li key={w.key}>
              <TicketLink id={w.id} className="text-[0.9375rem] font-medium leading-snug text-text-primary no-underline hover:underline">
                {w.title}
              </TicketLink>
              <p className="t-meta mt-1 flex flex-wrap items-center gap-x-1.5">
                {w.stuck ? (
                  <span className="broken font-medium">No update for {age(w.age)}</span>
                ) : (
                  <>
                    <span className="live-dot" aria-hidden />
                    {w.role === "Testing" ? "Tester checking" : `Building, try ${w.round} of ${w.of}`}
                  </>
                )}
                <span className="text-text-muted">
                  {scoped ? (
                    ""
                  ) : (
                    <>
                      · <ProjectLink project={w.project} />
                    </>
                  )}
                  {w.stuck ? "" : ` · ${age(w.age)}`}
                </span>
              </p>
            </li>
          ))}
        </ul>
      ) : (
        <p className="t-meta">Nothing is building right now{s.now.lastRunAgo ? `. The last step finished ${age(s.now.lastRunAgo)} ago.` : "."}</p>
      )}
      {next.length ? (
        <div className="mt-6">
          <h3 className="t-small mb-2 font-medium">Up next</h3>
          <ol className="space-y-3">
            {next.map((r) => (
              <li key={r.id} className="text-[0.9375rem] leading-snug">
                <TicketLink id={r.id} className="text-text-secondary no-underline hover:text-text-primary hover:underline">
                  {r.title}
                </TicketLink>
                <span className="t-small block">{scoped ? queueWord(r.state) : `${r.project} · ${queueWord(r.state)}`}</span>
              </li>
            ))}
          </ol>
          {more > 0 ? (
            <Link to={withProject("/work")} className="t-meta mt-3 inline-block hover:text-text-primary">
              {plural(more, "more ticket")} queued
            </Link>
          ) : null}
        </div>
      ) : null}
    </Section>
  )
}

/** Up next lists tickets in order already, so "Next" and "Ready" are the same thing there: both read Ready. */
const queueWord = (state: string) => (state === "Next" ? "Ready" : state)

/** Below xl the side column comes last, so a stopped plan says so under the title too. */
function PlanAlert({ limits: l }: { limits: Limits | null }) {
  if (!l || !("week" in l) || (l.state !== "paused-5h" && l.state !== "paused-week")) return null
  return (
    <span className="mt-1 block font-medium text-text-primary xl:hidden">
      Builders wait for the {l.state === "paused-5h" ? "5-hour" : "weekly"} limit{l.resumesAt ? `, back ${until(l.resumesAt)}` : ""}.
    </span>
  )
}

// ── Plan limits ─────────────────────────────────────────────────────────────
function Plan({ limits: l }: { limits: Limits | null }) {
  if (!l) return null
  if (!("week" in l))
    return (
      <Section quiet title="Plan">
        <p className="t-meta">{l.state === "apiKey" ? "Dobby runs on an API key: see Usage for spend." : planUnknown("lastReadAt" in l ? l.lastReadAt : null)}</p>
        <Link to="/usage" className="t-small mt-2 inline-block">
          See usage
        </Link>
      </Section>
    )
  const fiveCap = Number(l.line?.match(/5-hour \d+% \(cap (\d+)%\)/)?.[1]) || null
  const paused = l.state === "paused-5h" || l.state === "paused-week"
  return (
    <Section
      quiet
      title="Plan, all projects"
      aside={
        <Link to="/usage" className="t-small hover:text-text-primary">
          See usage
        </Link>
      }
    >
      {paused ? (
        <p className="mb-4 text-[0.9375rem] font-medium text-text-primary max-xl:hidden">
          Builders wait for the {l.state === "paused-5h" ? "5-hour" : "weekly"} limit{l.resumesAt ? `, back ${until(l.resumesAt)}` : ""}.
        </p>
      ) : null}
      <div className="space-y-6">
        <Meter label="This week" used={l.week.used} cap={l.week.cap} broken={l.week.used >= l.week.cap} note={l.week.resetsAt ? `Resets ${until(l.week.resetsAt)}` : undefined} />
        <Meter label="Last 5 hours" used={l.five.used} cap={fiveCap} broken={fiveCap != null && l.five.used >= fiveCap} note={l.five.resetsAt ? `Resets ${until(l.five.resetsAt)}` : undefined} />
        {l.reading?.model ? <Meter label={modelWeek(l.reading.model.name)} used={l.reading.model.used} note={`Resets ${until(l.reading.model.resetsAt)}`} /> : null}
      </div>
      {l.reading ? <p className="t-small mt-4">{planSource(l.reading)}</p> : null}
    </Section>
  )
}

// ── Paused, health ──────────────────────────────────────────────────────────
function Paused({ s }: { s: Snapshot }) {
  const p = pauses(s)
  const { run, busy } = useAct()
  if (!p.length) return null
  // Parts of the team first, one line each; projects and tickets as one line apiece, managed in Settings.
  const kinds = p.filter((x) => !x.scope.startsWith("project ") && !x.scope.startsWith("ticket #"))
  const projects = p.filter((x) => x.scope.startsWith("project ")),
    tickets = p.filter((x) => x.scope.startsWith("ticket #"))
  return (
    <Section quiet title="Paused">
      {projects.length || tickets.length ? (
        <p className="t-meta mb-3">
          {projects.length ? (
            <>
              <span className="text-text-primary">{plural(projects.length, "project")}</span>:{" "}
              {projects.map((x, i) => (
                <span key={x.scope}>
                  {i ? ", " : ""}
                  <ProjectLink project={x.scope.slice(8)} />
                </span>
              ))}
              .{" "}
            </>
          ) : null}
          {tickets.length ? (
            <>
              <span className="text-text-primary">{plural(tickets.length, "ticket")}</span> paused one by one.
            </>
          ) : null}
        </p>
      ) : null}
      <ul className="rows">
        {kinds.map((x) => (
          <li key={x.scope} className="flex items-center justify-between gap-3 py-2.5">
            <span className="min-w-0">
              <span className="block text-sm font-medium">{scopeWords(x.scope)}</span>
              <span className="t-small">{x.until ? `until ${new Date(x.until).toLocaleString("en-GB", { weekday: "short", hour: "2-digit", minute: "2-digit" })}` : `since ${ago(x.at)}`}</span>
            </span>
            <ActBtn size="sm" kind="ghost" busy={busy(resumeBody(x.scope))} onClick={() => void run(resumeBody(x.scope))}>
              Resume
            </ActBtn>
          </li>
        ))}
      </ul>
      <Link to="/settings?tab=pauses" className="t-small mt-3 inline-block hover:text-text-primary">
        Manage pauses
      </Link>
    </Section>
  )
}

type HealthItem = { check: string; ok: boolean; text: string; at?: number; fix?: string; cmd?: boolean; waiting?: number }
/** A setup cause (setupFailures): a warning like disk, never the red "broken" style. Short title: the cause's first sentence. */
const setupTitle = (text: string) => cleanNote(text.split(/(?<=\.)\s/)[0] ?? text, 80)
function Health({ s }: { s: Snapshot }) {
  const jobs = s.now.jobs
  const bad = ((s.health ?? []) as HealthItem[]).filter((h) => !h.ok)
  // disk is a warning (as on Health), never a failure; the reading's age goes first so truncation never hides it
  const failing = [
    ...jobs.failing.map((f) => ({ name: f.name, text: f.since ? `${f.since} ago · ${f.detail}` : f.detail, broken: f.name !== "disk", setup: undefined as HealthItem | undefined })),
    ...bad.map((h) => ({ name: h.check, text: h.at ? `${ago(h.at)} · ${h.text}` : h.text, broken: false, setup: h.check.startsWith("setup:") ? h : undefined })),
  ].filter((f, i, all) => all.findIndex((x) => x.name === f.name) === i)
  return (
    <Section quiet title="Dobby itself">
      {failing.length ? (
        <ul className="space-y-4">
          {failing.map((f) => (
            <li key={f.name} className={f.setup?.cmd ? "flex flex-wrap items-start justify-between gap-x-3" : undefined}>
              <div className="min-w-0">
                <p className={`text-sm font-medium ${f.broken ? "broken" : "text-text-primary"}`}>
                  {f.setup
                    ? f.setup.check === "setup:disk:"
                      ? "Disk space low"
                      : `Setup: ${setupTitle(f.setup.text)}`
                    : f.name === "disk"
                      ? "Disk space low"
                      : f.name.replace(/^./, (c) => c.toUpperCase())}
                </p>
                <p className="t-meta clamp-2">
                  {f.setup ? (
                    <>
                      {[f.setup.at ? ago(f.setup.at) : "", f.setup.waiting ? `${plural(f.setup.waiting, "ticket")} wait` : ""].filter(Boolean).join(" · ")}
                      {f.setup.at || f.setup.waiting ? " · " : ""}
                      {f.setup.cmd ? (
                        <span className="mono" title={f.setup.fix}>
                          {f.setup.fix}
                        </span>
                      ) : (
                        cleanNote(f.setup.fix ?? "", 140)
                      )}
                    </>
                  ) : (
                    cleanNote(
                      f.text.replace(/\b(\d+) ticket\(s\)/g, (_, n) => plural(Number(n), "ticket")),
                      140,
                    )
                  )}
                </p>
              </div>
              {f.setup?.cmd && f.setup.fix ? <CopyCmd cmd={f.setup.fix} className="max-sm:mt-2" /> : null}
            </li>
          ))}
        </ul>
      ) : (
        <p className="t-meta">All {jobs.total} background checks pass.</p>
      )}
      <p className="t-small mt-4">
        {s.now.lastTickAgo ? `Last heartbeat ${age(s.now.lastTickAgo)} ago.` : "No heartbeat recorded yet."}{" "}
        <Link to="/settings?tab=health" className="underline underline-offset-4 hover:text-text-primary">
          Health
        </Link>
      </p>
    </Section>
  )
}

// ── Shipped ─────────────────────────────────────────────────────────────────
function Shipped({ s, scope }: { s: Snapshot; scope: ReturnType<typeof useScope> }) {
  // one window for this panel, scoped or not: the same 7 days as the bars above and as Activity's week
  const a = useApi<ActivityPage>(`/api/activity?kind=merges&days=7${scope.any ? `&p=${scope.list.join(",")}` : ""}`)
  const days = shippedDays(s, scope.list) // the same numbers as the header total, scoped or not
  const max = Math.max(1, ...days.map((d) => d.n))
  const events = (a.data?.events ?? []).filter((e) => scope.has(refProject(e.ref)))
  return (
    <Section
      title="Shipped"
      aside={
        <Link to={withProject("/activity")} className="t-meta hover:text-text-primary">
          All activity
        </Link>
      }
    >
      {days.length ? (
        <figure className="mb-8" aria-label={`Tickets shipped per day: ${days.map((d) => `${weekday(d.day)} ${d.n}`).join(", ")}`}>
          <div className="flex h-24 items-end gap-2">
            {days.map((d, i) => (
              <div key={d.day} className="flex flex-1 flex-col items-center justify-end gap-1.5">
                <span className={`tnum text-[0.8125rem] ${i === days.length - 1 ? "text-text-primary" : "text-text-muted"}`}>{d.n}</span>
                <div className={`w-full max-w-10 rounded-t-[4px] ${i === days.length - 1 ? "bg-text-primary" : "bg-border-strong"}`} style={{ height: `${Math.max(2, (d.n / max) * 64)}px` }} />
              </div>
            ))}
          </div>
          <div className="mt-2 flex gap-2">
            {days.map((d, i) => (
              <span key={d.day} className={`flex-1 text-center text-[0.8125rem] ${i === days.length - 1 ? "font-medium text-text-primary" : "text-text-muted"}`}>
                {i === days.length - 1 ? "Today" : weekday(d.day)}
              </span>
            ))}
          </div>
          <figcaption className="sr-only">Shipped per day</figcaption>
        </figure>
      ) : null}
      {a.isLoading ? (
        <Rows n={3} />
      ) : a.error ? (
        <ErrorState error={a.error} retry={() => void a.refetch()} />
      ) : events.length ? (
        <>
          <p className="t-meta mb-2">
            {(a.data?.counts.merges ?? 0) > SHOWN ? `Latest ${SHOWN} of ` : ""}
            {plural(a.data?.counts.merges ?? events.length, "merge")} in the last 7 days
            {events.length > SHOWN || a.data?.more ? (
              <>
                ;{" "}
                <Link to={withProject("/activity?kind=merges&since=168")} className="underline underline-offset-4 hover:text-text-primary">
                  see all
                </Link>
              </>
            ) : (
              ""
            )}
          </p>
          <ul className="rows">
            {events.slice(0, SHOWN).map((e) => (
              <li key={e.id} className="flex items-baseline justify-between gap-4 py-3">
                <span className="min-w-0">
                  {e.ticket ? (
                    <TicketLink id={e.ticket} className="text-[0.9375rem] text-text-secondary no-underline hover:text-text-primary hover:underline">
                      {e.title}
                    </TicketLink>
                  ) : (
                    <span className="text-[0.9375rem] font-medium">{e.title}</span>
                  )}
                  <span className="t-small block">
                    {scope.one ? (
                      ""
                    ) : (
                      <>
                        <ProjectLink project={refProject(e.ref)} /> ·{" "}
                      </>
                    )}
                    {ago(e.t)}
                  </span>
                </span>
                {e.pr ? (
                  <a href={e.pr.url} target="_blank" rel="noreferrer" className="t-meta shrink-0 hover:text-text-primary">
                    PR <span className="mono">{e.pr.num}</span>
                  </a>
                ) : (
                  <span className="t-small shrink-0">{e.role === "You" ? "Marked done by you" : "Landed without a PR"}</span>
                )}
              </li>
            ))}
          </ul>
        </>
      ) : (
        <Empty title="Nothing merged in the last 7 days.">Merges show here as they land.</Empty>
      )}
    </Section>
  )
}
const SHOWN = 6
const weekday = (d: string) => new Date(`${d}T12:00:00`).toLocaleDateString("en-GB", { weekday: "short" })

// ── No project yet ──────────────────────────────────────────────────────────
function Welcome({ w }: { w: { root: string; repos: { name: string; path: string; added: boolean }[]; leaves: string[] } }) {
  const [shown, setShown] = useState(12)
  return (
    <div className="max-w-3xl">
      <h1 className="t-page">Give Dobby its first project</h1>
      <p className="t-body mt-3">Dobby works on git repos with a GitHub remote. Add one from a terminal; it checks the install and test commands, then waits for your first ticket.</p>
      <code className="mt-6 block rounded-lg bg-bg-surface px-4 py-3 font-mono text-[0.9375rem]">dobby init ~/path/to/repo</code>
      {w.repos.length ? (
        <Section title={`Repos in ${w.root}`} count={w.repos.length} className="mt-12">
          <ul className="rows">
            {w.repos.slice(0, shown).map((r) => (
              <li key={r.path} className="flex items-baseline justify-between gap-3 py-3">
                <span className="text-[0.9375rem] font-medium">{r.name}</span>
                <span className="mono t-small">{r.added ? "added" : `dobby init ${r.path}`}</span>
              </li>
            ))}
          </ul>
          {w.repos.length > shown ? (
            <Btn kind="ghost" className="mt-3" onClick={() => setShown(w.repos.length)}>
              Show all {w.repos.length}
            </Btn>
          ) : null}
        </Section>
      ) : null}
      {w.leaves.length ? (
        <Section title="What stays on this machine">
          <ul className="t-body list-disc space-y-1 pl-5">
            {w.leaves.map((l) => (
              <li key={l}>{l}</li>
            ))}
          </ul>
        </Section>
      ) : null}
    </div>
  )
}
