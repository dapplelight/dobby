// Team: the projects Dobby works on and the roles that do the work. Roles can be paused, and their instructions edited.
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@dapplelight/signet-ui/components/dialog"
import { ChevronRight } from "lucide-react"
import { useState } from "react"
import { ago, plural, usd } from "../../design/format.ts"
import { KIND_WORDS } from "../../design/projects.ts"
import { ActBtn, Btn, ErrorState, PageHeader, Rows, Section, useAct } from "../components/ui.tsx"
import { get, useApi } from "../lib/api.ts"
import { Link } from "../lib/router.tsx"
import { ProjectLink, useScope } from "../components/ProjectPicker.tsx"
import { useSnapshot } from "../lib/api.ts"
import { activeOpen, needsYouByProject, openByProject } from "../../design/counts.ts"
import { projectSets } from "../../design/projects.ts"

type Share = { usd: number; pct: number }
type Project = { name: string; path: string; branch: string; paused: boolean; open: number; needsYou: number; share: Share | null; lastMerge: string | null }
type Role = {
  name: string
  edited: boolean
  title: string
  file: string
  does: string
  model: string
  effort: string
  rules: string[]
  ruleCount: number
  pauseKind: string | null
  paused: boolean
  share: Share | null
}
type Team = { at: number; billing: string; known: boolean; projects: Project[]; roles: Role[] }

export default function Team() {
  const q = useApi<Team>("/api/team")
  const snap = useSnapshot().data
  const scope = useScope()
  const t = q.data
  if (q.error && !t) return <ErrorState error={q.error} retry={() => void q.refetch()} />
  if (!t)
    return (
      <>
        <PageHeader title="Team" />
        <Rows n={8} />
      </>
    )
  const dollars = t.billing === "apiKey" || !t.known // no plan week reported yet: dollars, as Usage shows them
  // a role with no row of its own in Usage (its runs are in "Other roles") shows no figure rather than a wrong one
  const share = (s: Share | null) => (!s ? "" : dollars ? usd(s.usd) : s.pct === 0 && s.usd > 0 ? "<0.1%" : `${s.pct}%`)
  // Open and "needs you" come from the snapshot through the shared selectors, so they match Home and the switcher.
  const open = snap ? openByProject(snap) : null,
    needs = snap ? needsYouByProject(snap, projectSets(snap).paused) : null
  const projects = t.projects
    .filter((p) => scope.has(p.name))
    .map((p) => ({ ...p, open: open?.get(p.name) ?? p.open, needsYou: needs ? (needs.get(p.name) ?? 0) : p.needsYou }))
    .sort((a, b) => Number(a.paused) - Number(b.paused) || b.needsYou - a.needsYou || a.name.localeCompare(b.name))
  return (
    <div>
      <PageHeader
        title="Team"
        sub={`${plural(t.projects.filter((p) => !p.paused && scope.has(p.name)).length, "project")} active${
          snap
            ? ` with ${plural(
                activeOpen(snap, projectSets(snap), (p) => scope.has(p)),
                "open ticket",
              )}`
            : ""
        }, ${plural(t.roles.length, "role")}. ${dollars ? `Amounts are this week's ${t.billing === "apiKey" ? "spend" : "cost if billed per use"}` : "Percentages are this week's plan use"}.`}
      />
      <Section title={scope.one ? "Project" : "Projects"} id="projects" count={scope.one ? undefined : projects.length}>
        <ul className="rows">
          {projects.map((p) => (
            <ProjectRow key={p.name} p={p} share={share(p.share)} />
          ))}
        </ul>
      </Section>
      <Section title={scope.any ? "Roles, shared by every project" : "Roles"} id="roles" count={t.roles.length}>
        <ul className="rows">
          {[...t.roles]
            .sort((a, b) => a.title.localeCompare(b.title))
            .map((r) => (
              <RoleRow key={r.name} r={r} share={share(r.share)} />
            ))}
        </ul>
      </Section>
    </div>
  )
}

function ProjectRow({ p, share }: { p: Project; share: string }) {
  const { run, busy } = useAct()
  const body = { action: p.paused ? "resume" : "pause", kind: "project", project: p.name } as const
  return (
    <li className="grid gap-x-6 gap-y-2 py-4 md:grid-cols-[minmax(0,1fr)_auto] md:items-center" data-row>
      <div className="min-w-0">
        <div className="flex flex-wrap items-baseline gap-x-3">
          <ProjectLink project={p.name} className="t-row" heading />
          {p.paused ? <span className="t-small">Paused</span> : null}
          {p.needsYou ? (
            <Link to={`/?p=${encodeURIComponent(p.name)}`} className="text-sm font-medium text-text-primary underline-offset-2 hover:underline">
              {plural(p.needsYou, "thing")} need{p.needsYou === 1 ? "s" : ""} you
            </Link>
          ) : null}
        </div>
        <p className="t-small mt-1">
          {plural(p.open, "open ticket")} · {share} this week · {p.lastMerge ? `last merge ${ago(p.lastMerge)}` : "nothing merged yet"}
        </p>
        <p className="t-small mt-0.5 text-text-muted">
          {p.path.replace(/^~\/projects\//, "")}, branch {p.branch}
        </p>
      </div>
      <div className="flex flex-wrap gap-2">
        <ActBtn size="sm" data-key="p" busy={busy(body)} onClick={() => void run(body)}>
          {p.paused ? "Resume" : "Pause"}
        </ActBtn>
      </div>
    </li>
  )
}

/** One line per role: name, what it does, model, share. Edit and pause show on hover or focus; the row opens to the rules. */
function RoleRow({ r, share }: { r: Role; share: string }) {
  const { run, busy } = useAct()
  const [open, setOpen] = useState(false)
  const [edit, setEdit] = useState(false)
  const [resetting, setResetting] = useState(false)
  const pause = r.pauseKind ? ({ action: r.paused ? "resume" : "pause", kind: r.pauseKind } as const) : null
  return (
    <li data-row className="reveal-row">
      <div className="flex items-center gap-3 hover:bg-bg-elevated/40">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="grid min-w-0 flex-1 grid-cols-[1rem_minmax(0,1fr)_3.5rem] items-baseline gap-x-3 gap-y-0.5 py-3 text-left md:grid-cols-[1rem_14rem_minmax(0,1fr)_11rem_3.5rem]"
        >
          <ChevronRight className={`size-4 self-center text-text-muted transition-transform max-md:row-span-2 ${open ? "rotate-90" : ""}`} aria-hidden />
          <span className="min-w-0 text-[0.9375rem] font-medium text-text-primary">
            {r.title}
            {r.paused ? <span className="t-small ml-2 font-normal">Paused</span> : r.edited ? <span className="t-small ml-2 font-normal">Edited</span> : null}
          </span>
          <span className="clamp-2 t-small max-md:col-span-2 max-md:col-start-2 max-md:row-start-2">{r.does}</span>
          <span className="t-small hidden truncate md:block">{[r.model || "default model", r.effort].filter(Boolean).join(", ")}</span>
          <span className="tnum text-right text-sm text-text-secondary max-md:col-start-3 max-md:row-start-1">{share}</span>
        </button>
        <div className="reveal hidden w-[9.5rem] shrink-0 justify-end gap-1 md:flex">
          <ActBtn size="sm" kind="ghost" onClick={() => setEdit(true)} aria-label={`Edit instructions for ${r.title}`}>
            Edit
          </ActBtn>
          {pause ? (
            <ActBtn size="sm" kind="ghost" busy={busy(pause)} onClick={() => void run(pause)} aria-label={`${r.paused ? "Resume" : "Pause"} ${KIND_WORDS[r.pauseKind!]?.toLowerCase() ?? r.pauseKind}`}>
              {r.paused ? "Resume" : "Pause"}
            </ActBtn>
          ) : null}
        </div>
      </div>
      {open ? (
        <div className="pb-5 pl-7">
          <p className="t-small">
            <span className="mono">{r.name}</span> · {[r.model || "default model", r.effort && `${r.effort} effort`].filter(Boolean).join(", ")}
            {r.edited ? " · edited by you" : ""}
          </p>
          <p className="t-body mt-2 max-w-[70ch]">{r.does}</p>
          {r.ruleCount ? (
            <details className="mt-3">
              <summary className="t-meta cursor-pointer hover:text-text-primary">{plural(r.ruleCount, "rule")}</summary>
              <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-text-secondary">
                {r.rules.map((x, i) => (
                  <li key={i}>{x}</li>
                ))}
              </ul>
            </details>
          ) : null}
          <div className="mt-4 flex flex-wrap gap-2">
            <ActBtn size="sm" onClick={() => setEdit(true)}>
              Edit instructions
            </ActBtn>
            {r.edited ? (
              resetting ? (
                <>
                  <ActBtn size="sm" kind="broken" busy={busy({ action: "resetRole", name: r.name })} onClick={() => void run({ action: "resetRole", name: r.name }).then(() => setResetting(false))}>
                    Yes, back to default
                  </ActBtn>
                  <Btn size="sm" kind="ghost" onClick={() => setResetting(false)}>
                    Keep my edits
                  </Btn>
                </>
              ) : (
                <ActBtn size="sm" kind="ghost" onClick={() => setResetting(true)}>
                  Back to default
                </ActBtn>
              )
            ) : null}
            {pause ? (
              <ActBtn size="sm" kind="ghost" busy={busy(pause)} onClick={() => void run(pause)}>
                {r.paused ? "Resume" : "Pause"} {KIND_WORDS[r.pauseKind!]?.toLowerCase() ?? r.pauseKind}
              </ActBtn>
            ) : null}
          </div>
        </div>
      ) : null}
      {edit ? <RoleEditor name={r.name} title={r.title} file={r.file} onClose={() => setEdit(false)} /> : null}
    </li>
  )
}

function RoleEditor({ name, title, file, onClose }: { name: string; title: string; file: string; onClose: () => void }) {
  const q = useApi<{ name: string; text: string }>(`/api/role/${name}`)
  const [text, setText] = useState<string | null>(null)
  const { run, busy } = useAct()
  const value = text ?? q.data?.text ?? ""
  const save = async () => {
    const r = await run({ action: "saveRole", name, text: value })
    if (r?.ok) onClose()
  }
  return (
    <Dialog
      open
      onOpenChange={(o) => {
        if (!o) onClose()
      }}
    >
      <DialogContent className="overlay max-w-3xl">
        <DialogHeader>
          <DialogTitle className="t-section">{title}</DialogTitle>
          <DialogDescription className="t-small">
            <span className="mono">{file}</span>. Saving keeps your copy beside the default; Undo puts the old text back.
          </DialogDescription>
        </DialogHeader>
        {q.isLoading ? (
          <Rows n={6} />
        ) : q.error ? (
          <ErrorState error={q.error} retry={() => void get(`/api/role/${name}`)} />
        ) : (
          <textarea
            className="field mono h-[55vh] resize-y text-[0.8125rem] leading-relaxed"
            value={value}
            onChange={(e) => setText(e.target.value)}
            aria-label={`Instructions for ${title}`}
            spellCheck={false}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void save()
            }}
          />
        )}
        <DialogFooter className="gap-2">
          <Btn kind="ghost" onClick={onClose}>
            Cancel
          </Btn>
          <ActBtn kind="primary" disabled={!text || text === q.data?.text} busy={busy({ action: "saveRole", name, text: value })} onClick={() => void save()}>
            Save
          </ActBtn>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
