// Goals: one line per goal (short name, a modest bar, "x of y", due), late first, then closest to done.
// Grouped by project; the header drills into that project. A row opens to the full text and the tickets left.
import { ChevronRight } from "lucide-react"
import { useState } from "react"
import { goalName, plural, shortDate } from "../../design/format.ts"
import { projectSets } from "../../design/projects.ts"
import { Empty, ErrorState, PageHeader, Rows, TicketLink } from "../components/ui.tsx"
import { ProjectLink, useScoped } from "../components/ProjectPicker.tsx"
import type { GoalRow } from "../lib/api.ts"

const ratio = (g: GoalRow) => g.done / Math.max(1, g.total)
const byUrgency = (a: GoalRow, b: GoalRow) => Number(b.late) - Number(a.late) || ratio(b) - ratio(a)

export default function Goals() {
  const q = useScoped()
  const s = q.data
  if (q.error && !s) return <ErrorState error={q.error} retry={() => void q.refetch()} />
  if (!s) return <Rows n={6} />
  const sets = projectSets(s)
  const hidden = (p: string) => !q.scope.any && sets.paused.has(p)
  const live = s.goalRows.filter((g) => g.total > 0 && g.done < g.total && !hidden(g.project)).sort(byUrgency)
  const done = s.goalRows.filter((g) => g.total > 0 && g.done >= g.total)
  const empty = s.goalRows.filter((g) => g.total === 0 && !hidden(g.project))
  const paused = s.goalRows.filter((g) => hidden(g.project) && g.total > g.done)
  const late = live.filter((g) => g.late).length
  // Projects with a late goal first, then the one whose best goal is closest to done.
  const byProject = [...live.reduce((m, g) => m.set(g.project, [...(m.get(g.project) ?? []), g]), new Map<string, GoalRow[]>())]
  return (
    <div>
      <PageHeader
        title="Goals"
        sub={
          live.length ? (
            <>
              {plural(live.length, "goal")} in progress
              {late ? (
                <>
                  , <span className="broken">{late} late</span>
                </>
              ) : null}
              .
            </>
          ) : (
            "Nothing in progress."
          )
        }
      />
      {!s.goalRows.length ? (
        <Empty title={q.scope.any ? `No goals in ${q.scope.label} yet.` : "No goals yet."}>Add a Goals list to a project file, or a milestone on GitHub; tickets then line up behind them.</Empty>
      ) : null}
      {byProject.map(([p, gs]) => (
        <section key={p} className="mb-12" aria-label={p}>
          {q.scope.one ? null : (
            <h2 className="t-section mb-2">
              <ProjectLink project={p} heading /> <span className="tnum ml-1 text-base font-normal text-text-muted">{gs.length}</span>
            </h2>
          )}
          <ul className="rows max-w-[64rem]">
            {gs.map((g) => (
              <Goal key={g.id} g={g} />
            ))}
          </ul>
        </section>
      ))}
      <div className="mt-4 space-y-3">
        {done.length ? <FoldGoals label={`${plural(done.length, "goal")} done`} goals={done} scoped={!!q.scope.one} /> : null}
        {paused.length ? <FoldGoals label={`${plural(paused.length, "goal")} in paused projects`} goals={paused} scoped={false} /> : null}
        {empty.length ? <FoldGoals label={`${plural(empty.length, "goal")} with no tickets yet`} goals={empty} scoped={!!q.scope.one} /> : null}
      </div>
      <p className="t-small mt-10">Dobby reads goals from GitHub milestones and each project file's Goals list.</p>
    </div>
  )
}

function Goal({ g }: { g: GoalRow }) {
  const [open, setOpen] = useState(false)
  const name = goalName(g.title)
  const due = g.status || (g.due ? `Due ${shortDate(g.due)}` : "")
  // A short name ("Launch 1") says little: the rest of the goal's text, or else the next ticket in it, sits under it.
  const desc = name !== g.title ? g.title.slice(name.replace(/…$/, "").length).replace(/^[\s.:,;()–-]+/, "") : g.left[0] ? `Next: ${g.left[0].title}` : ""
  return (
    <li>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="grid w-full grid-cols-[1rem_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1.5 py-3 text-left hover:bg-bg-elevated/40 sm:grid-cols-[1rem_minmax(0,1fr)_7rem_5.5rem_12rem]"
      >
        <ChevronRight className={`size-4 text-text-muted transition-transform ${open ? "rotate-90" : ""}`} aria-hidden />
        <span className="col-span-2 min-w-0 sm:col-span-1">
          <span className="clamp-2 block text-[0.9375rem] font-medium leading-snug text-text-primary">
            {name}
            {g.draft ? <span className="t-small ml-2 font-normal">Draft</span> : null}
          </span>
          {desc ? <span className="t-small clamp-1 mt-0.5 block font-normal first-letter:uppercase">{desc}</span> : null}
        </span>
        <span className="col-start-2 h-1.5 rounded-full bg-bg-elevated sm:col-start-auto" role="img" aria-label={`${g.done} of ${g.total} done`}>
          <span className={`block h-1.5 rounded-full bg-text-secondary`} style={{ width: `${ratio(g) * 100}%` }} />
        </span>
        <span className="tnum text-right text-[0.875rem] text-text-secondary">
          {g.done} of {g.total}
        </span>
        <span className={`col-start-2 text-[0.8125rem] sm:col-start-auto sm:text-right sm:whitespace-nowrap ${g.late ? "font-medium broken" : "text-text-muted"}`}>{due}</span>
      </button>
      {open ? (
        <div className="pb-4 pl-7">
          {name !== g.title ? <p className="t-body mb-3 max-w-[65ch]">{g.title}</p> : null}
          {g.left.length ? (
            <ul className="space-y-1.5">
              {g.left.map((t) => (
                <li key={t.id} className="flex items-baseline justify-between gap-4">
                  <TicketLink id={t.id} className="text-[0.9375rem] text-text-primary no-underline hover:underline">
                    {t.title}
                  </TicketLink>
                  <span className="t-small shrink-0">{t.mark === "running" ? "Building" : "Waiting"}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="t-small">No tickets left.</p>
          )}
        </div>
      ) : null}
    </li>
  )
}

function FoldGoals({ label, goals, scoped }: { label: string; goals: GoalRow[]; scoped: boolean }) {
  const [open, setOpen] = useState(false)
  return (
    <div>
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="flex items-center gap-2 text-sm font-medium text-text-muted hover:text-text-primary">
        <ChevronRight className={`size-4 transition-transform ${open ? "rotate-90" : ""}`} aria-hidden />
        {label}
      </button>
      {open ? (
        <ul className="rows mt-2 pl-6 opacity-80">
          {goals.map((g) => (
            <li key={g.id} className="flex items-baseline justify-between gap-4 py-2.5">
              <span className="min-w-0 text-[0.9375rem]">
                <span className="clamp-1 block text-text-primary">{goalName(g.title)}</span>
                {scoped ? null : (
                  <span className="t-small block">
                    <ProjectLink project={g.project} />
                  </span>
                )}
              </span>
              <span className="t-small shrink-0 tnum">
                {g.done} of {g.total}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}
