// The new-ticket dialog: from anywhere with N. The same rules as the server's NewTicket schema, checked here first so mistakes show in place.
import { openByProject } from "../../design/counts.ts"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@dapplelight/signet-ui/components/dialog"
import { useEffect, useState } from "react"
import { projectSets } from "../../design/projects.ts"
import { useSnapshot } from "../lib/api.ts"
import { setUi, useUi } from "../lib/ui-store.ts"
import { ActBtn, Btn, useAct } from "./ui.tsx"

const LAST = "dobby.newTicket.project"
const store = {
  get: () => {
    try {
      return localStorage.getItem(LAST) ?? ""
    } catch {
      return ""
    }
  },
  set: (v: string) => {
    try {
      localStorage.setItem(LAST, v)
    } catch {}
  },
}

const SIZE_NAME: Record<string, string> = { XS: "Tiny (XS)", S: "Small (S)", M: "Medium (M)", L: "Large (L)", XL: "Huge (XL)" }

export function NewTicket() {
  const { newTicket } = useUi()
  const s = useSnapshot().data
  const { run, anyBusy } = useAct()
  const sets = projectSets(s)
  const [project, setProject] = useState("")
  const [title, setTitle] = useState("")
  const [done, setDone] = useState("")
  const [size, setSize] = useState("")
  const [tried, setTried] = useState(false)
  const open = !!newTicket
  useEffect(() => {
    if (!newTicket) return
    const last = store.get()
    // The chosen scope, else the project you filed for last, else the active project with the most open work; never just the first by name.
    const busiest = s ? [...openByProject(s)].filter(([p]) => sets.active.includes(p)).sort((a, b) => b[1] - a[1])[0]?.[0] : undefined
    setProject(newTicket.project ?? new URLSearchParams(location.search).get("p")?.split(",")[0] ?? (sets.all.includes(last) ? last : (busiest ?? sets.active[0] ?? sets.all[0] ?? "")))
    setTitle(newTicket.title ?? "")
    setDone("")
    setSize("")
    setTried(false)
  }, [open]) // eslint-disable-line react-hooks/exhaustive-deps
  const mode = s?.doneModes[project] ?? "off"
  const sizes = Object.entries(s?.queue.estimates ?? {})
  // An estimate only helps when the sizes differ; "about 1%" on every size says nothing, so then the size names stand alone.
  const telling = new Set(sizes.map(([, v]) => Math.round(Number(v)))).size === sizes.length
  const errors = {
    project: !project ? "Pick a project" : "",
    title: !title.trim() ? "Say what to build" : title.trim().length > 300 ? "Keep it under 300 characters" : "",
    done: done.trim().length > 2000 ? "Keep it under 2000 characters" : mode === "block" && !done.trim() ? "This project needs a done-when line before work starts" : "",
  }
  const bad = Object.values(errors).some(Boolean)
  const submit = async () => {
    setTried(true)
    if (bad) return
    const r = await run({ action: "add", project, title: title.trim(), done_when: done.trim(), size: size || undefined })
    if (r?.ok) {
      store.set(project)
      setUi({ newTicket: false })
    }
  }
  const err = (k: keyof typeof errors, id: string) =>
    tried && errors[k] ? (
      <p id={id} className="mt-1.5 text-sm broken">
        {errors[k]}
      </p>
    ) : null
  return (
    <Dialog open={open} onOpenChange={(o) => setUi({ newTicket: o ? newTicket || {} : false })}>
      <DialogContent className="overlay max-h-[calc(100dvh-2rem)] max-w-[min(36rem,calc(100%-2rem))] gap-0 overflow-y-auto p-6 sm:max-w-[36rem]">
        <DialogTitle className="t-section">New ticket</DialogTitle>
        <DialogDescription className="t-body mt-1">This ticket goes straight into the queue. A builder takes it when one is free.</DialogDescription>
        <form
          className="mt-6 space-y-5"
          onSubmit={(e) => {
            e.preventDefault()
            void submit()
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
              e.preventDefault()
              void submit()
            }
          }}
        >
          <div>
            <label className="label" htmlFor="nt-title">
              What should Dobby build?
            </label>
            <input
              id="nt-title"
              className="field"
              autoFocus
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="e.g. Add a dark mode toggle to settings"
              aria-invalid={tried && !!errors.title}
              aria-describedby="nt-title-err"
            />
            {err("title", "nt-title-err")}
          </div>
          <div className="grid gap-4 sm:grid-cols-[1fr_12rem]">
            <div>
              <label className="label" htmlFor="nt-project">
                Project
              </label>
              <select id="nt-project" className="field" value={project} onChange={(e) => setProject(e.target.value)} aria-invalid={tried && !!errors.project}>
                {!project ? <option value="">Pick a project</option> : null}
                {sets.active.map((p) => (
                  <option key={p} value={p}>
                    {p}
                  </option>
                ))}
                {[...sets.paused, ...sets.test]
                  .filter((p) => !sets.active.includes(p))
                  .map((p) => (
                    <option key={p} value={p}>
                      {p} ({sets.paused.has(p) ? "paused" : "test"})
                    </option>
                  ))}
              </select>
              {err("project", "nt-project-err")}
            </div>
            <div>
              <label className="label" htmlFor="nt-size">
                Size
              </label>
              <select id="nt-size" className="field" value={size} onChange={(e) => setSize(e.target.value)}>
                <option value="">Let Dobby decide</option>
                {sizes.map(([k, v]) => (
                  <option key={k} value={k}>
                    {SIZE_NAME[k] ?? k}
                    {telling ? `, about ${v}% of a week` : ""}
                  </option>
                ))}
              </select>
            </div>
          </div>
          {sets.paused.has(project) ? <p className="text-sm text-text-secondary">{project} is paused: the ticket waits until you resume it.</p> : null}
          <div>
            <label className="label" htmlFor="nt-done">
              Done when <span className="font-normal text-text-muted">{mode === "block" ? "(needed)" : "(optional)"}</span>
            </label>
            <textarea
              id="nt-done"
              className="field"
              rows={3}
              value={done}
              onChange={(e) => setDone(e.target.value)}
              aria-invalid={tried && !!errors.done}
              aria-describedby="nt-done-hint nt-done-err"
              placeholder="e.g. The toggle switches themes and the choice survives a reload."
            />
            <p id="nt-done-hint" className="t-small mt-1.5">
              {mode === "draft"
                ? "Leave it empty and Dobby drafts one for you to check. The Tester judges the work against it."
                : mode === "block"
                  ? "The Tester judges the work against this line; the ticket waits until it has one."
                  : "The Tester judges the work against this line."}
            </p>
            {err("done", "nt-done-err")}
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2 pt-2">
            <span className="t-small mr-auto max-sm:hidden">⌘ Enter adds it</span>
            <Btn kind="ghost" onClick={() => setUi({ newTicket: false })}>
              Cancel
            </Btn>
            <ActBtn kind="primary" type="submit" busy={anyBusy}>
              Add ticket
            </ActBtn>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  )
}
