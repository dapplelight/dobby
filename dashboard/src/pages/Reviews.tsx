// Reviews: how the reviewer is doing, then every reviewed pull request. Failing ones carry Fix findings / Accept.
import { useQueryClient } from "@tanstack/react-query"
import { ChevronRight } from "lucide-react"
import { useState } from "react"
import { ago, dayName, duration, pct, plural, share } from "../../design/format.ts"
import { ActBtn, Btn, Empty, ErrorState, Mark, PageHeader, Rows, Section, TicketLink, useAct } from "../components/ui.tsx"
import { get, useApi, type ReviewRow, type ReviewsPage } from "../lib/api.ts"
import { refProject } from "../../design/projects.ts"
import { ProjectLink, useScope } from "../components/ProjectPicker.tsx"

/** The reviewer files a finding it cannot place under "Other": say what that means. */
// the kind is read from the finding's own words (findings.ts kindOf); a finding no rule matches is a general one, mostly logic bugs
const kindWord = (k: string) => (k === "Other" ? "General" : k)
const VERDICT: Record<string, string> = { pass: "Passed", fail: "Sent back", skip: "Skipped", error: "Review failed", merged: "Merged" }

export default function Reviews() {
  const q = useApi<ReviewsPage>("/api/reviews?limit=50")
  const qc = useQueryClient()
  const [older, setOlder] = useState<ReviewRow[]>([])
  const [more, setMore] = useState<boolean | null>(null)
  const [loading, setLoading] = useState(false)
  const [showAll, setShowAll] = useState(false)
  const scope = useScope()
  const p = q.data
  if (q.error && !p) return <ErrorState error={q.error} retry={() => void q.refetch()} />
  if (!p)
    return (
      <>
        <PageHeader title="Reviews" />
        <Rows n={8} />
      </>
    )
  const n = p.numbers
  const all = [...p.prs, ...older]
  const prs = scope.any ? all.filter((r) => scope.has(refProject(r.ref))) : all
  const repos = new Set(prs.map((r) => r.repo))
  const accuracy = scope.any ? p.accuracy.filter((a) => repos.has(a.repo)) : p.accuracy
  const back = prs.filter((r) => r.verdict === "fail" || r.round > 1).length // sent back at least once, as the unscoped count
  const loadMore = async () => {
    const last = all.at(-1)
    if (!last) return
    setLoading(true)
    try {
      const path = `/api/reviews?limit=50&before=${encodeURIComponent(last.at)}`
      const r = await qc.fetchQuery({ queryKey: [path], queryFn: () => get<ReviewsPage>(path) })
      setOlder([...older, ...r.prs])
      setMore(r.more)
    } finally {
      setLoading(false)
    }
  }
  const maxWeek = Math.max(1, ...n.weeks.map((w) => w.reviews))
  // Weeks, findings and the 7-day line count every project: in a scoped view they fold away under their own label.
  const globals = (
    <>
      {n.weeks.length ? (
        <Section quiet title="By week" id="weeks">
          <p className="t-small mb-2">7-day windows, the newest ending today.</p>
          <ul className="space-y-2.5">
            {n.weeks.map((w) => (
              <li key={w.from} className="grid grid-cols-[4.5rem_minmax(0,1fr)_5.5rem] items-center gap-3 text-sm">
                <span className="text-text-muted">{w.label}</span>
                <span className="h-2 rounded-full bg-bg-elevated">
                  <span className="block h-2 rounded-full bg-text-secondary" style={{ width: `${(w.reviews / maxWeek) * 100}%` }} />
                </span>
                <span className="tnum text-right text-text-secondary">
                  {w.reviews}
                  {w.pct != null ? <span className="text-text-muted"> · {w.pct}%</span> : null}
                </span>
              </li>
            ))}
          </ul>
        </Section>
      ) : null}
      <Section quiet title="Findings, last 7 days" id="findings">
        <dl className="grid grid-cols-2 gap-y-3 text-[0.9375rem]">
          <dt className="text-text-secondary">Found</dt>
          <dd className="tnum text-right text-text-primary">{n.findings.total.toLocaleString("en")}</dd>
          <dt className="text-text-secondary">Fixed</dt>
          <dd className="tnum text-right text-text-primary">{n.findings.fixed.toLocaleString("en")}</dd>
          <dt className="text-text-secondary">Dismissed</dt>
          <dd className="tnum text-right text-text-primary">{n.findings.dismissed.toLocaleString("en")}</dd>
          <dt className="text-text-secondary">Still open</dt>
          <dd className="tnum text-right text-text-primary">{n.findings.open.toLocaleString("en")}</dd>
        </dl>
        {n.kinds.length ? (
          <details className="mt-4">
            <summary className="t-meta cursor-pointer py-2 hover:text-text-primary">By kind</summary>
            <table className="mt-2 w-full text-sm">
              <thead>
                <tr className="text-text-muted">
                  <th className="py-1.5 text-left font-normal">Kind</th>
                  <th className="text-right font-normal" title="Blocking">
                    Must fix
                  </th>
                  <th className="text-right font-normal">Should</th>
                  <th className="text-right font-normal">Nits</th>
                </tr>
              </thead>
              <tbody>
                {n.kinds.map((k) => (
                  <tr key={k.kind} className="border-t border-border-subtle">
                    <td className="py-1.5 text-text-secondary">{kindWord(k.kind)}</td>
                    <td className="tnum text-right">{k.b}</td>
                    <td className="tnum text-right">{k.s}</td>
                    <td className="tnum text-right">{k.n}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </details>
        ) : null}
      </Section>
      <Section quiet title="Last 7 days" id="score">
        <p className="t-meta">
          {plural(p.scoreboard.opened, "pull request")} opened, {p.scoreboard.sentBack} sent back, {p.scoreboard.merged} merged.
        </p>
        <SentBack prs={(p.scoreboard as { sentBackPrs?: { repo: string; pr: number; url: string; rounds: number }[] }).sentBackPrs ?? []} />
      </Section>
    </>
  )
  return (
    <div>
      {scope.any ? (
        <PageHeader title="Reviews" sub={`${plural(prs.length, "pull request")} reviewed${prs.length ? `, ${pct((back / prs.length) * 100)} sent back` : ""}, from the latest ${all.length}.`} />
      ) : (
        <PageHeader
          title="Reviews"
          sub={
            n.reviewed
              ? `${plural(n.reviewed, "pull request")} reviewed${n.sentBackPct != null ? `, ${pct(n.sentBackPct)} sent back` : ""}.${n.medianMinutes != null ? ` A review takes about ${duration(n.medianMinutes * 60_000)}.` : ""}`
              : "Nothing reviewed yet."
          }
        />
      )}
      {scope.any && prs.length ? (
        <div className="mb-14 grid grid-cols-2 gap-x-8 gap-y-8 md:grid-cols-4">
          <Fig n={String(prs.length)} label="reviewed, loaded so far" />
          <Fig n={pct((back / prs.length) * 100)} label="sent back" />
        </div>
      ) : null}
      {scope.any ? null : (
        <div className="mb-14 grid grid-cols-2 gap-x-8 gap-y-8 md:grid-cols-4">
          <Fig n={n.reviewed.toLocaleString("en")} label="reviewed" />
          <Fig n={pct(n.sentBackPct)} label="sent back" />
          <Fig n={pct(n.fixedPct)} label="of findings fixed" />
          <Fig n={String(n.reverts)} label={n.reverts === 1 ? "revert after merge" : "reverts after merge"} broken={n.reverts > 0} />
        </div>
      )}
      <div className="grid gap-x-16 lg:grid-cols-[minmax(0,1fr)_22rem]">
        <div className="min-w-0">
          <Section title="Pull requests" id="prs">
            {!prs.length ? (
              scope.any ? (
                <Empty title={`No ${scope.label} reviews in the latest ${all.length}.`}>Show older reviews to look further back.</Empty>
              ) : (
                <Empty title="No reviews yet.">Reviews show up here once Dobby opens a pull request.</Empty>
              )
            ) : (
              byDay(prs).map(([day, rs], i) =>
                i === 0 ? (
                  <div key={day} className="mb-8">
                    <h3 className="t-group mb-1">{day}</h3>
                    <ul className="rows">
                      {rs.map((r) => (
                        <Pr key={`${r.repo}#${r.pr}#${r.at}`} r={r} />
                      ))}
                    </ul>
                  </div>
                ) : (
                  // Older days fold: their count and how many were sent back, the rows on a click.
                  <details key={day} className="group/d mb-2 [&_.text-text-primary]:text-text-secondary">
                    <summary className="t-group flex cursor-pointer list-none items-center gap-2 py-2 hover:text-text-primary">
                      <ChevronRight className="size-4 transition-transform group-open/d:rotate-90" aria-hidden />
                      {day}
                      <span className="t-meta font-normal">
                        {plural(rs.length, "review")}
                        {rs.some((r) => r.verdict === "fail") ? `, ${rs.filter((r) => r.verdict === "fail").length} sent back` : ""}
                      </span>
                    </summary>
                    <ul className="rows mb-4">
                      {rs.map((r) => (
                        <Pr key={`${r.repo}#${r.pr}#${r.at}`} r={r} />
                      ))}
                    </ul>
                  </details>
                ),
              )
            )}
            {(more ?? p.more) ? (
              <Btn className="mt-4" onClick={() => void loadMore()} disabled={loading}>
                {loading ? "Loading…" : "Show older"}
              </Btn>
            ) : null}
          </Section>
        </div>
        <aside className="min-w-0 lg:border-l lg:border-border-subtle lg:pl-10">
          {accuracy.length ? (
            <Section quiet title="Were the findings right?" id="accuracy">
              <p className="t-small mb-1">Every finding so far, per repo and kind: the share the builder fixed, against those you dismissed as intended or nobody acted on for two weeks.</p>
              <ul className="rows">
                {(showAll ? accuracy : accuracy.slice(0, 4)).map((a) => (
                  <li key={`${a.repo}${a.kind}`} className="flex items-baseline justify-between gap-4 py-2.5 text-sm">
                    <span className="min-w-0">
                      <span className="text-text-primary">{kindWord(a.kind)}</span>
                      <span className="t-small block truncate">{(a as { project?: string }).project ?? a.repo}</span>
                    </span>
                    <span className="tnum shrink-0 text-right text-text-secondary">
                      <span className="text-text-primary">{share(a.fixed, a.fixed + a.dismissed + a.ignored)}</span>{" "}
                      <span className="t-small block">
                        {[`${a.fixed} fixed`, a.dismissed ? `${a.dismissed} dismissed` : "", a.ignored ? `${a.ignored} left open` : ""].filter(Boolean).join(" · ")}
                      </span>
                    </span>
                  </li>
                ))}
              </ul>
              {accuracy.length > 4 ? (
                <button type="button" className="t-meta mt-2 hover:text-text-primary" onClick={() => setShowAll(!showAll)}>
                  {showAll ? "Show fewer" : `Show all ${accuracy.length}`}
                </button>
              ) : null}
            </Section>
          ) : null}
          {scope.any ? (
            <details className="group/g">
              <summary className="t-group flex cursor-pointer list-none items-center gap-2 py-2 hover:text-text-primary">
                <ChevronRight className="size-4 transition-transform group-open/g:rotate-90" aria-hidden />
                Numbers for all projects
              </summary>
              <div className="mt-6">{globals}</div>
            </details>
          ) : (
            globals
          )}
        </aside>
      </div>
    </div>
  )
}

/** Reviews grouped by the day they happened, newest first. */
function byDay(rs: ReviewRow[]) {
  return [...rs.reduce((m, r) => m.set(dayName(r.at), [...(m.get(dayName(r.at)) ?? []), r]), new Map<string, ReviewRow[]>())]
}

function Fig({ n, label, broken }: { n: string; label: string; broken?: boolean }) {
  return (
    <div>
      <div className={`t-figure ${broken ? "broken" : ""}`}>{n}</div>
      <div className="t-meta mt-1">{label}</div>
    </div>
  )
}

function Pr({ r }: { r: ReviewRow }) {
  const { run, busy } = useAct()
  const failing = r.verdict === "fail"
  const counts = [r.b ? plural(r.b, "must-fix", "must-fixes") : null, r.s ? `${r.s} should-fix` : null, r.n ? plural(r.n, "nit") : null].filter(Boolean)
  return (
    <li className="py-2.5" data-row>
      {/* The title on up to two lines with the verdict beside it, then where and what underneath. */}
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-4 gap-y-0.5">
        <span className="clamp-2 min-w-0 text-[0.9375rem] font-medium" title={r.title}>
          {r.ticket ? (
            <TicketLink id={r.ticket} className="text-text-primary no-underline hover:underline">
              {r.title}
            </TicketLink>
          ) : /^Pull request \d+$/.test(r.title) ? (
            <a href={r.url} target="_blank" rel="noreferrer" className="font-normal italic text-text-secondary hover:text-text-primary">
              Untitled pull request
            </a>
          ) : (
            <span className="text-text-primary">{r.title}</span>
          )}
        </span>
        <span
          className="t-small clamp-1 col-start-1 row-start-2"
          title={`${counts.length ? counts.join(", ") : "No findings"}${r.files != null ? ` · ${plural(r.files, "file")}` : ""}${r.tookMin != null ? ` · took ${duration(r.tookMin * 60_000)}` : ""}`}
        >
          <ProjectLink project={refProject(r.ref)} /> ·{" "}
          <a href={r.url} target="_blank" rel="noreferrer" className="hover:text-text-primary">
            PR <span className="mono">{r.pr}</span>
          </a>{" "}
          · {counts.length ? counts[0] : "no findings"} · {ago(r.at)}
        </span>
        <span className="col-start-2 row-start-1 text-right">
          <Mark
            state={failing || r.verdict === "error" ? "fail" : r.verdict === "pass" ? "pass" : r.verdict === "merged" ? "merged" : "wait"}
            word={`${VERDICT[r.verdict] ?? r.verdict}${r.round > 1 ? `, round ${r.round}` : ""}`}
          />
        </span>
      </div>
      {failing ? (
        <div className="mt-2 flex flex-wrap gap-2">
          <ActBtn
            size="sm"
            kind="primary"
            data-key="f"
            keyHint="F"
            busy={busy({ action: "reviewfix", repo: r.repo, pr: r.pr })}
            onClick={() => void run({ action: "reviewfix", repo: r.repo, pr: r.pr })}
          >
            Fix findings
          </ActBtn>
          <ActBtn size="sm" data-key="a" keyHint="A" busy={busy({ action: "reviewaccept", repo: r.repo, pr: r.pr })} onClick={() => void run({ action: "reviewaccept", repo: r.repo, pr: r.pr })}>
            Accept as is
          </ActBtn>
        </div>
      ) : null}
    </li>
  )
}

function SentBack({ prs }: { prs: { repo: string; pr: number; url: string; rounds: number }[] }) {
  const [open, setOpen] = useState(false)
  if (!prs.length) return null
  return (
    <div className="mt-3">
      <button type="button" className="t-meta hover:text-text-primary" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? "Hide" : "Show"} the {plural(prs.length, "pull request")} sent back
      </button>
      {open ? (
        <ul className="mt-2 space-y-1.5 text-sm">
          {prs.map((x) => (
            <li key={`${x.repo}${x.pr}`} className="flex justify-between gap-3">
              <a href={x.url} target="_blank" rel="noreferrer" className="text-text-secondary hover:text-text-primary">
                {(x as { project?: string }).project ?? x.repo.split("/")[1]} PR <span className="mono">{x.pr}</span>
              </a>
              <span className="t-small">{plural(x.rounds, "round")}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}
