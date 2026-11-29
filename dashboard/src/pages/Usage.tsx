// Usage: how much of the plan (or the API budget) is gone, who used it, and what it bought.
import { ChevronRight } from "lucide-react"
import { duration, modelWeek, pct, planSource, planUnknown, plural, shortDate, until, usd } from "../../design/format.ts"
import { ErrorState, Meter, PageHeader, Rows, Section } from "../components/ui.tsx"
import { useApi, useSnapshot, type Snapshot, type SpendPage } from "../lib/api.ts"
import { useParam } from "../lib/router.tsx"
import { ProjectLink, useScope } from "../components/ProjectPicker.tsx"

const WEEK = 7 * 86_400_000
type Named = { name: string; usd: number }
type Spend = {
  total: number
  byRole: Named[]
  byModel: Named[]
  perDay: { day: string; usd: number }[]
  perShippedByApp: { app: string; usd: number; shipped: number; reworkFixes: number; perTicket: number | null }[]
}
type Quality = {
  passPct: number | null
  rework: { tickets: number; avgBuilds: number; once: number; twice: number; more: number }
  checker: { checks: number; sentBack: number; pct: number | null }
  passRateByRepo: { repo: string; project?: string; pass: number; total: number; pct: number }[]
}
type Outcomes = { shipped: number; markedDone?: number; reworkFixes: number; medianHours: number | null; noTouchPct: number | null; perDay: { day: string; n: number }[] }
type Telemetry = {
  has: boolean
  events: number
  time: { toolMin: number; modelMin: number }
  slowest: { tool: string; calls: number; p50Ms: number; p90Ms: number; totalSec: number }[]
  toolFailures: { tool: string; calls: number; failed: number; failPct: number }[]
  denials: { tool: string; source: string; count: number }[]
  apiErrors: { total: number }
  costByKind: { kind: string; requests: number; usd: number; cachePct: number }[]
  coverage: { pct: number }
}
type Receipt = { shipped: number; days: number; mode: string; extraUsd: number; weekPctUsed: number | null; from: string; to: string }
const dayMonth = (d: string) => new Date(`${d}T12:00:00`).toLocaleDateString("en-GB", { day: "numeric", month: "short" })
/** Percent per merge: a tenth of a percent, "<0.1%" below that (2.2% over 28 merges), never rounded away. */
const perMergePct = (n: number) => (n < 0.1 ? "<0.1%" : `${Math.round(n * 10) / 10}%`)

export default function Usage() {
  const sp = useApi<SpendPage>("/api/spend")
  const [days, setDays] = useParam("days", "7")
  const snap = useSnapshot()
  const scope = useScope()
  const range = useApi<Snapshot>(days === "7" ? null : `/api/snapshot?days=${days}`)
  const s = days === "7" ? snap.data : range.data
  const p = sp.data
  if (sp.error && !p) return <ErrorState error={sp.error} retry={() => void sp.refetch()} />
  if (!p || !snap.data)
    return (
      <>
        <PageHeader title="Usage" />
        <Rows n={8} />
      </>
    )
  const api = p.mode === "apiKey"
  // Plan limits come from Claude's own reading; until one arrives there is no week to measure against, so say so instead of drawing 0%.
  const known = api || p.resetsAt != null
  const lim = snap.data.limits,
    reading = lim && "reading" in lim ? lim.reading : undefined
  const mine = p.projects.filter((r) => scope.any && scope.has(r.name))
  const mineUsd = mine.reduce((t, r) => t + r.usd, 0),
    minePct = mine.reduce((t, r) => t + r.pct, 0)
  const plan = (
    <Section title={scope.any ? "The whole plan this week" : "This week"} id="week" quiet={scope.any}>
      {api && p.api ? (
        <div className="grid gap-6 sm:grid-cols-2">
          <Meter label="This week" used={p.api.weeklyUsd ? (p.api.spentUsd / p.api.weeklyUsd) * 100 : 0} note={`${usd(p.api.spentUsd)} of ${usd(p.api.weeklyUsd)}`} />
          <Meter label="Today" used={p.api.dailyUsd && p.api.todayUsd != null ? (p.api.todayUsd / p.api.dailyUsd) * 100 : 0} note={`${usd(p.api.todayUsd)} of ${usd(p.api.dailyUsd)} a day`} />
        </div>
      ) : !known ? (
        <p className="t-body">{planUnknown(lim && "lastReadAt" in lim ? lim.lastReadAt : null)} Spend still counts below.</p>
      ) : (
        <>
          <WeekCurve p={p} now={snap.data.week.series} />
          <div className="mt-8 grid gap-6 sm:grid-cols-2">
            <Meter label="This week" used={p.used} cap={p.cap} broken={p.cap != null && p.used >= p.cap} note={p.resetsAt ? `Resets ${until(p.resetsAt)}` : undefined} />
            {p.five ? (
              <Meter
                label="Last 5 hours"
                used={p.five.used}
                cap={Number((snap.data.limits as { line?: string } | null)?.line?.match(/5-hour \d+% \(cap (\d+)%\)/)?.[1]) || undefined}
                note={p.five.resetsAt ? `Resets ${until(p.five.resetsAt)}` : undefined}
              />
            ) : null}
            {reading?.model ? <Meter label={modelWeek(reading.model.name)} used={reading.model.used} note={`Resets ${until(reading.model.resetsAt)}`} /> : null}
          </div>
          {reading ? <p className="t-small mt-4">{planSource(reading)}</p> : null}
        </>
      )}
    </Section>
  )
  const side = (
    <>
      {p.past.length ? (
        <Section quiet title="Past weeks" id="past">
          <p className="t-small mb-2">{api ? "7-day windows before this one." : "Plan weeks, from one reset to the next."}</p>
          <ul className="rows">
            {p.past
              .filter((w) => w.landed != null || w.usd > 0)
              .map((w) => (
                <li key={w.start} className="grid grid-cols-[7rem_minmax(0,1fr)] items-baseline gap-3 py-2.5 text-[0.9375rem]">
                  <span className="whitespace-nowrap text-text-secondary">
                    {shortDate(w.start)}–{shortDate(w.start + WEEK)}
                  </span>
                  <span className="tnum text-right text-text-primary">
                    {w.landed != null ? `${w.landed}% used` : "no reading"}
                    <span className="t-small ml-2" title="Your plan is a flat fee. This is what the same work would cost if billed per use.">
                      {usd(w.usd)} if billed per use
                    </span>
                  </span>
                </li>
              ))}
          </ul>
          {p.unused ? (
            <p className="t-small mt-3">
              On average {p.unused.pct}% of each week's plan went unused over the last {plural(p.unused.weeks, "week")}
              {p.unused.usd != null ? ` (${usd(p.unused.usd)} in all)` : ""}.
            </p>
          ) : null}
        </Section>
      ) : null}
      {s ? <Receipt r={s.receipt as Receipt} known={known} /> : null}
      {s ? <TimeGoes t={s.telemetry as Telemetry} /> : null}
    </>
  )
  return (
    <div>
      <PageHeader
        title="Usage"
        sub={
          scope.any ? (
            <>
              {scope.label} used {api || !known ? usd(mineUsd) : `${Math.round(minePct * 10) / 10}% of the plan`} this week{scope.one && mine[0] ? `, ${mine[0].countWord}` : ""}.{" "}
              {known ? <span className="text-text-muted">The whole plan is at {api ? usd(p.api?.spentUsd) : pct(p.used)}.</span> : null}
            </>
          ) : api ? (
            `Dobby runs on an API key: ${usd(p.api?.spentUsd)} spent this week${p.api?.weeklySet ? ` of ${usd(p.api.weeklyUsd)}` : ""}.`
          ) : !known ? undefined : (
            `${pct(p.used)} of this week's plan used${p.cap != null ? `, Dobby pauses new work at ${p.cap}%` : ""}${p.resetsAt ? `. Resets ${until(p.resetsAt)}` : ""}.`
          )
        }
      />
      <div className="grid gap-x-16 lg:grid-cols-[minmax(0,1fr)_22rem]">
        <div className="min-w-0">
          {plan}
          <Section title="Who used it" id="who" aside={<span className="t-meta">{known && !api && p.startsAt ? `This plan week, since ${shortDate(p.startsAt)}` : "Last 7 days"}</span>}>
            <div className="grid gap-10 sm:grid-cols-2">
              {/* Before Claude reports a week there is nothing to take a percentage of: the rows show the last 7 days in dollars. */}
              <Shares title={scope.any ? "By project, all projects" : "By project"} rows={p.projects} api={api || !known} top={p.top} pick={scope.any ? scope.has : undefined} />
              {scope.any ? null : <Shares title="By role" rows={p.roles} api={api || !known} />}
            </div>
          </Section>
          <div className="mb-6 flex flex-wrap items-baseline justify-between gap-4">
            <h2 className="t-section">What it bought</h2>
            <div className="tabs" role="tablist" aria-label="Window">
              {[
                ["7", "7 days"],
                ["30", "30 days"],
              ].map(([d, l]) => (
                <button key={d} type="button" role="tab" className="tab" aria-selected={days === d} onClick={() => setDays(d)}>
                  {l}
                </button>
              ))}
            </div>
          </div>
          {!s ? <Rows n={4} /> : <Bought s={s} scope={scope} />}
        </div>
        <aside className="min-w-0 lg:border-l lg:border-border-subtle lg:pl-10">
          {scope.any ? (
            <details className="group/g">
              <summary className="t-meta flex cursor-pointer list-none items-center gap-2 py-2 hover:text-text-primary">
                <ChevronRight className="size-4 transition-transform group-open/g:rotate-90" aria-hidden />
                Past weeks and where time goes
              </summary>
              <div className="mt-6">{side}</div>
            </details>
          ) : (
            side
          )}
        </aside>
      </div>
    </div>
  )
}

/** This week's curve against the cap, with past weeks faint behind it. x is time through the week, y is percent used. */
function WeekCurve({ p, now }: { p: SpendPage; now: { t: number; pct: number }[] }) {
  if (!p.startsAt) return null
  const W = 600,
    H = 180,
    top = Math.max(100, p.cap ?? 0)
  const path = (series: { t: number; pct: number }[], start: number) =>
    series.map((r, i) => `${i ? "L" : "M"}${(((r.t - start) / WEEK) * W).toFixed(1)},${(H - (r.pct / top) * H).toFixed(1)}`).join("")
  const nowX = ((Date.now() - p.startsAt) / WEEK) * W
  return (
    <figure>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="h-44 w-full overflow-visible"
        role="img"
        aria-label={`This week's use climbing to ${p.used}%${p.cap != null ? ` against a ${p.cap}% stop line` : ""}, with the last ${p.past.length} weeks behind it`}
        preserveAspectRatio="none"
      >
        {[0, 25, 50, 75, 100].map((y) => (
          <line key={y} x1="0" x2={W} y1={H - (y / top) * H} y2={H - (y / top) * H} stroke="var(--border-subtle)" vectorEffect="non-scaling-stroke" />
        ))}
        {p.past.map((w) => (
          <path key={w.start} d={path(w.series, w.start)} fill="none" stroke="var(--text-disabled)" strokeWidth="1" vectorEffect="non-scaling-stroke" />
        ))}
        {p.cap != null ? <line x1="0" x2={W} y1={H - (p.cap / top) * H} y2={H - (p.cap / top) * H} stroke="var(--destructive)" strokeDasharray="4 4" vectorEffect="non-scaling-stroke" /> : null}
        <line x1={nowX} x2={nowX} y1="0" y2={H} stroke="var(--border-strong)" vectorEffect="non-scaling-stroke" />
        <path d={path(now, p.startsAt)} fill="none" stroke="var(--text-primary)" strokeWidth="2.5" vectorEffect="non-scaling-stroke" strokeLinejoin="round" />
      </svg>
      <figcaption className="t-small mt-2 flex flex-wrap justify-between gap-2">
        <span>{shortDate(p.startsAt)}</span>
        <span>Bold: this week · faint: past weeks{p.cap != null ? ` · dashed: stop at ${p.cap}%` : ""}</span>
        <span>{p.resetsAt ? shortDate(p.resetsAt) : ""}</span>
      </figcaption>
    </figure>
  )
}

function Shares({ title, rows, api, top, pick }: { title: string; rows: SpendPage["projects"]; api: boolean; top?: string | null; pick?: (p: string) => boolean }) {
  const known = new Set(useSnapshot().data?.projects ?? [])
  const max = Math.max(1e-9, ...rows.map((r) => (api ? r.usd : r.pct)))
  return (
    <div>
      <h3 className="t-group mb-3">{title}</h3>
      {!rows.length ? (
        <p className="t-small">No split by {title.toLowerCase().includes("role") ? "role" : "project"} recorded yet this week.</p>
      ) : (
        <ul className="space-y-3">
          {rows.map((r) => {
            // Rows that are not a project (your own Claude use, planning) sit quieter than Dobby's projects.
            const other = top !== undefined && !known.has(r.name)
            return (
              <li key={r.name} className={(pick && !pick(r.name)) || other ? "opacity-60" : ""}>
                <div className="flex items-baseline justify-between gap-3 text-[0.9375rem]">
                  <span className={`min-w-0 truncate text-text-primary ${pick?.(r.name) ? "font-semibold" : ""}`}>
                    {known.has(r.name) ? <ProjectLink project={r.name} /> : r.name}
                    {r.name === top ? <span className="t-small ml-2">Uses the most</span> : null}
                  </span>
                  <span className="tnum shrink-0 text-text-secondary">{api ? usd(r.usd) : r.pct === 0 && r.usd > 0 ? "<0.1%" : `${r.pct}%`}</span>
                </div>
                <div className="mt-1.5 h-1.5 rounded-full bg-bg-elevated">
                  <div className={`h-1.5 rounded-full ${other ? "bg-text-muted" : "bg-text-secondary"}`} style={{ width: `${((api ? r.usd : r.pct) / max) * 100}%` }} />
                </div>
                <p className="t-small mt-1">
                  {r.countWord}
                  {r.perMerged ? `${r.countWord ? " · " : ""}${api ? usd(r.perMerged) : perMergePct(r.perMerged)} per merge` : ""}
                  {!api ? (
                    <span title="Your plan is a flat fee. This is what the same work would cost if billed per use.">{`${r.countWord || r.perMerged ? " · " : ""}${usd(r.usd)} if billed per use`}</span>
                  ) : (
                    ""
                  )}
                </p>
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}

function Bought({ s, scope }: { s: Snapshot; scope: ReturnType<typeof useScope> }) {
  const o = s.outcomes as unknown as Outcomes,
    q = s.quality as Quality,
    sp = s.spend as Spend
  const apps = sp.perShippedByApp.filter((a) => scope.has(a.app))
  const repos = q.passRateByRepo.filter((r) => scope.has(r.project ?? r.repo.split("/")[1]))
  if (scope.any)
    return (
      <div className="mb-14 grid gap-10 sm:grid-cols-2">
        <div>
          <h3 className="t-group mb-3">Per merge</h3>
          {apps.length ? (
            <ul className="rows">
              {apps.map((a) => (
                <li key={a.app} className="flex items-baseline justify-between gap-3 py-2 text-sm">
                  <span className="min-w-0">
                    <ProjectLink project={a.app} className="text-text-primary" />
                    <span className="t-small block">
                      {a.shipped} merged · {plural(a.reworkFixes, "fix round")}
                    </span>
                  </span>
                  <span className="tnum text-text-secondary">{usd(a.perTicket)}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="t-small">Nothing shipped in this window.</p>
          )}
        </div>
        <div>
          <h3 className="t-group mb-3">Reviews passed</h3>
          {repos.length ? (
            <ul className="space-y-1.5 text-sm">
              {repos.map((r) => (
                <li key={r.repo} className="flex justify-between gap-3">
                  <span className="truncate text-text-secondary">{r.project ?? r.repo.split("/")[1]}</span>
                  <span className="tnum text-text-primary">
                    {r.pct}% <span className="t-small">of {r.total}</span>
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="t-small">No reviews in this window.</p>
          )}
        </div>
      </div>
    )
  const maxDay = Math.max(1e-9, ...sp.perDay.map((d) => d.usd))
  return (
    <div className="mb-14">
      <div className="grid grid-cols-2 gap-8 md:grid-cols-4">
        <div>
          <div className="t-figure">{o.shipped.toLocaleString("en")}</div>
          <div className="t-meta mt-1">tickets shipped{o.markedDone ? ` (incl. ${o.markedDone} marked done)` : ""}</div>
        </div>
        <div>
          <div className="t-figure">{usd(sp.total)}</div>
          <div className="t-meta mt-1" title="Your plan is a flat fee. This is what the same work would cost if billed per use.">
            if billed per use
          </div>
        </div>
        <div>
          <div className="t-figure whitespace-nowrap">{o.medianHours != null ? (o.medianHours >= 1 ? `${o.medianHours.toFixed(1)} h` : duration(o.medianHours * 3_600_000)) : "–"}</div>
          <div className="t-meta mt-1">ticket to merge, middle case</div>
        </div>
        <div>
          <div className="t-figure">{pct(o.noTouchPct)}</div>
          <div className="t-meta mt-1">shipped without you touching it</div>
        </div>
      </div>
      <div className="mt-10 grid gap-10 sm:grid-cols-2">
        <div>
          <h3 className="t-group mb-3">Spend per day</h3>
          <ul className="space-y-2">
            {sp.perDay.map((d) => (
              <li key={d.day} className="grid grid-cols-[4rem_minmax(0,1fr)_4rem] items-center gap-3 text-sm">
                <span className="text-text-muted">{shortDate(d.day)}</span>
                <span className="h-2 rounded-full bg-bg-elevated">
                  <span className="block h-2 rounded-full bg-text-secondary" style={{ width: `${(d.usd / maxDay) * 100}%` }} />
                </span>
                <span className="tnum text-right text-text-secondary">{usd(d.usd)}</span>
              </li>
            ))}
          </ul>
        </div>
        <div>
          <h3 className="t-group mb-3">Per merge</h3>
          <ul className="rows">
            {apps.map((a) => (
              <li key={a.app} className="flex items-baseline justify-between gap-3 py-2 text-sm">
                <span className="min-w-0">
                  <ProjectLink project={a.app} className="text-text-primary" />
                  <span className="t-small block">
                    {a.shipped} merged · {plural(a.reworkFixes, "fix round")}
                  </span>
                </span>
                <span className="tnum text-text-secondary">{usd(a.perTicket)}</span>
              </li>
            ))}
          </ul>
        </div>
      </div>
      <details className="mt-8">
        <summary className="t-meta flex cursor-pointer list-none items-center gap-2 py-2 hover:text-text-primary [[open]>&_svg]:rotate-90">
          <ChevronRight className="size-4 transition-transform" aria-hidden />
          Spend by role and by model
        </summary>
        <div className="mt-3 grid gap-10 sm:grid-cols-2">
          <Split title="By run type" rows={sp.byRole.filter((r) => r.usd >= 0.005)} total={sp.total} />
          <Split title="By model" rows={sp.byModel} total={sp.total} />
        </div>
      </details>
      <details className="mt-6">
        <summary className="t-meta cursor-pointer py-2 hover:text-text-primary">Quality: review rounds passed and rework</summary>
        <p className="t-body mt-2 max-w-[70ch]">
          {q.passPct != null ? `${q.passPct}% of review rounds passed. ` : ""}
          {q.rework.tickets ? `${q.rework.once} of ${q.rework.tickets} tickets built once, ${q.rework.twice} twice, ${q.rework.more} more often (${q.rework.avgBuilds} builds on average). ` : ""}
          {q.checker.checks ? `The tester checked ${plural(q.checker.checks, "build")} and sent back ${q.checker.sentBack}.` : ""}
        </p>
        {repos.length ? (
          <ul className="mt-3 grid gap-x-8 gap-y-1.5 text-sm sm:grid-cols-2">
            {repos.map((r) => (
              <li key={r.repo} className="flex justify-between gap-3">
                <span className="truncate text-text-secondary">{r.project ?? r.repo.split("/")[1]}</span>
                <span className="tnum text-text-primary">
                  {r.pct}% <span className="t-small">of {r.total}</span>
                </span>
              </li>
            ))}
          </ul>
        ) : null}
      </details>
    </div>
  )
}

function Split({ title, rows, total }: { title: string; rows: Named[]; total: number }) {
  return (
    <div>
      <h3 className="t-group mb-3">{title}</h3>
      <ul className="space-y-1.5 text-sm">
        {rows.map((r) => (
          <li key={r.name} className="flex justify-between gap-3">
            <span className="text-text-secondary">{r.name}</span>
            <span className="tnum text-text-primary">
              {usd(r.usd)} <span className="t-small">{total ? Math.round((r.usd / total) * 100) : 0}%</span>
            </span>
          </li>
        ))}
      </ul>
    </div>
  )
}

function Receipt({ r, known }: { r: Receipt | undefined; known: boolean }) {
  if (!r) return null
  return (
    <Section quiet title="Receipt" id="receipt">
      <p className="t-body">
        {plural(r.shipped, "pull request")} merged in the last {plural(r.days, "day")} ({dayMonth(r.from)}–{dayMonth(r.to)})
        {r.mode === "plan" && known && r.weekPctUsed != null ? `, Dobby's runs over those days using about ${Math.round(r.weekPctUsed)}% of a week's plan` : ""}
        {r.extraUsd ? `, plus ${usd(r.extraUsd)} extra` : ", nothing extra paid"}.
      </p>
    </Section>
  )
}

function TimeGoes({ t }: { t: Telemetry | undefined }) {
  if (!t?.has) return null
  const total = t.time.toolMin + t.time.modelMin
  return (
    <Section quiet title="Where time goes" id="time">
      <p className="t-body">
        {t.time.modelMin > t.time.toolMin ? "Thinking" : "Running tools"} takes most of it: {duration(t.time.modelMin * 60_000)} in the model, {duration(t.time.toolMin * 60_000)} in tools.
      </p>
      <div className="mt-3 flex h-2 overflow-hidden rounded-full bg-bg-elevated" aria-hidden>
        <div className="bg-text-primary" style={{ width: `${(t.time.modelMin / Math.max(1, total)) * 100}%` }} />
        <div className="bg-text-muted/60 flex-1" />
      </div>
      <details className="mt-4">
        <summary className="t-meta flex cursor-pointer list-none items-center gap-2 py-2 hover:text-text-primary [[open]>&_svg]:rotate-90">
          <ChevronRight className="size-4 transition-transform" aria-hidden />
          Slowest tools and failed calls
        </summary>
        <h3 className="t-group mb-2 mt-3">Slowest tools</h3>
        <ul className="space-y-1.5 text-sm">
          {t.slowest.slice(0, 6).map((x) => (
            <li key={x.tool} className="flex justify-between gap-3">
              <span className="mono text-text-secondary">{x.tool}</span>
              <span className="tnum text-text-primary">
                {duration(x.totalSec * 1000)} <span className="t-small">{plural(x.calls, "call")}</span>
              </span>
            </li>
          ))}
        </ul>
        {t.toolFailures.some((x) => x.failed) ? (
          <>
            <h3 className="t-group mb-2 mt-6">Tool calls that failed</h3>
            <ul className="space-y-1.5 text-sm">
              {t.toolFailures
                .filter((x) => x.failed)
                .slice(0, 6)
                .map((x) => (
                  <li key={x.tool} className="flex justify-between gap-3">
                    <span className="mono text-text-secondary">{x.tool}</span>
                    <span className="tnum text-text-primary">
                      {x.failed} <span className="t-small">of {x.calls}</span>
                    </span>
                  </li>
                ))}
            </ul>
          </>
        ) : null}
      </details>
      {t.denials.length ? (
        <p className="t-small mt-4">
          The guard blocked{" "}
          {plural(
            t.denials.reduce((a, d) => a + d.count, 0),
            "command",
          )}
          {t.apiErrors.total ? `; the model API errored ${plural(t.apiErrors.total, "time")}` : ""}.
        </p>
      ) : null}
      <p className="t-small mt-2">
        From {plural(t.events, "event")}, covering {t.coverage.pct}% of runs.
      </p>
    </Section>
  )
}
