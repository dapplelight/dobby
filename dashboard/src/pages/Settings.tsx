// Settings: what is paused, every config key (searchable, editable with Undo), secrets as set or not, Dobby's own health, usage stats.
import { ChevronRight, Search } from "lucide-react"
import { useMemo, useState } from "react"
import { plural, shortDate, shortPaths, until } from "../../design/format.ts"
import { KIND_WORDS, PAUSE_KINDS, pauses, resumeBody, scopeWords } from "../../design/projects.ts"
import { ActBtn, Btn, Confirm, Empty, ErrorState, Mark, PageHeader, Rows, Section, useAct } from "../components/ui.tsx"
import { useApi, useSnapshot } from "../lib/api.ts"
import { useScope } from "../components/ProjectPicker.tsx"
import { useParam } from "../lib/router.tsx"
/** Optional checks that are about the machine, not a missing integration: "Warning", never "Not set up". */
const WARN_ONLY = new Set(["disk", "time zone"])

type Key = {
  key: string
  section: string
  kind: "boolean" | "number" | "string" | "enum" | "list" | "map"
  type: string
  desc: string
  default: unknown
  value: unknown
  source: string
  changed: boolean
  options?: string[]
  min?: number
  max?: number
}
type Config = { file: string; repoFile: string; secretsFile: string; warnings: string[]; keys: Key[]; secrets: { name: string; set: boolean }[] }
type Health = { checks: { name: string; ok: boolean; detail: string; fix: string; required: boolean }[]; schedules: { name: string; what: string; when: string; next: number | null }[] }
type Providers = { routing: boolean; rows: { id: string; label: string; kind: string; detected: boolean; key: string; enabled: boolean | null }[]; hidden: number }

const SECTIONS = ["plan", "review", "notifications", "deploys", "safety", "providers", "stats", "advanced"]
/** The handful most people change, first and open; the rest of the 290-odd keys stay in their closed sections. */
const COMMON = [
  "pacing.weekCap",
  "billing.mode",
  "billing.dailyUsd",
  "timezone",
  "quietHours",
  "safety.everyMerge",
  "github.mergeMethod",
  "review.provider",
  "coach.enabled",
  "dashboard.hidePausedProjects",
  "dashboard.hideTestProjects",
]
const SECTION_WORDS: Record<string, string> = {
  common: "Common",
  plan: "Planning",
  review: "Review and merge",
  notifications: "Notifications",
  deploys: "Deploys",
  safety: "Safety",
  providers: "Providers",
  stats: "Usage stats",
  advanced: "Advanced",
}
// The page in three groups: what runs now, how Dobby is set up, and what it records.
const TABS = [
  ["pauses", "Pauses"],
  ["health", "Health"],
  ["config", "Config and secrets"],
  ["stats", "Usage stats"],
] as const
type Tab = (typeof TABS)[number][0]

/** "1 failing, 1 warning, 2 not set up": required checks fail; machine checks warn; other optional ones are only not set up. */
const healthWords = (bad: { required: boolean; name: string }[]) => {
  const f = bad.filter((c) => c.required).length,
    w = bad.filter((c) => !c.required && WARN_ONLY.has(c.name)).length,
    o = bad.length - f - w
  return [f ? `${f} failing` : "", w ? plural(w, "warning") : "", o ? `${o} not set up` : ""].filter(Boolean).join(", ")
}

export default function Settings() {
  // The nav flags Health while checks fail: orange for required ones, a plain count for advisory ones.
  const checks = useApi<Health>("/api/health").data?.checks.filter((c) => !c.ok) ?? []
  const broken = checks.filter((c) => c.required).length
  const flag = (id: string) =>
    id !== "health" || !checks.length ? null : (
      <span className={`count ${broken ? "broken font-medium" : ""}`} aria-label={healthWords(checks)}>
        {broken || checks.length}
      </span>
    )
  const [param, setTab] = useParam("tab", "")
  const [q] = useParam("q", "")
  const hash = typeof location !== "undefined" ? location.hash.slice(1) : ""
  const tab: Tab = TABS.find(([id]) => id === param)?.[0] ?? (q ? "config" : hash === "secrets" ? "config" : TABS.find(([id]) => id === hash)?.[0]) ?? "pauses"
  return (
    <div>
      <PageHeader title="Settings" sub={<ScopeNote />} />
      <div className="tabs mb-8" role="tablist" aria-label="Settings">
        {TABS.map(([id, l]) => (
          <button key={id} role="tab" type="button" className="tab" aria-selected={tab === id} onClick={() => setTab(id === "pauses" ? "" : id)}>
            {l}
            {flag(id)}
          </button>
        ))}
      </div>
      <div role="tabpanel" className="min-w-0 max-w-[60rem]">
        {tab === "pauses" ? <Pauses /> : tab === "health" ? <HealthSection /> : tab === "config" ? <ConfigSection /> : <Stats />}
      </div>
    </div>
  )
}

/** Settings belong to the whole machine; with a project chosen, say so and offer that project's own pause. */
function ScopeNote() {
  const scope = useScope(),
    project = scope.one
  const s = useSnapshot().data
  const { run, busy } = useAct()
  if (!scope.any) return null
  if (!project) return <span>Settings apply to every project, not only {scope.label}.</span>
  const paused = pauses(s).some((p) => p.scope === `project ${project}`) || !!s?.projectFlags?.[project]?.paused
  const body = { action: paused ? "resume" : "pause", kind: "project", project } as const
  return (
    <span className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-2">
      <span>
        {project} is {paused ? "paused" : "running"}. Everything else here applies to every project.
      </span>
      <ActBtn size="sm" kind={paused ? "primary" : "default"} busy={busy(body)} onClick={() => void run(body)}>
        {paused ? `Resume ${project}` : `Pause ${project}`}
      </ActBtn>
    </span>
  )
}

function Pauses() {
  const s = useSnapshot().data
  const { run, busy } = useAct()
  const [len, setLen] = useState("")
  const [sure, setSure] = useState(false)
  const list = pauses(s)
  const on = (scope: string) => list.find((p) => p.scope === scope)
  const other = list.filter((p) => p.scope.startsWith("project ") || p.scope.startsWith("ticket "))
  const all = on("everything") ?? on("all")
  return (
    <Section
      title="Pauses"
      id="pauses"
      aside={
        <label className="flex items-center gap-2 t-meta">
          Pause for
          <select className="field !w-auto !py-1.5" value={len} onChange={(e) => setLen(e.target.value)}>
            <option value="">until I resume</option>
            <option value="30m">30 minutes</option>
            <option value="2h">2 hours</option>
            <option value="1d">a day</option>
          </select>
        </label>
      }
    >
      {!s ? (
        <Rows n={4} />
      ) : (
        <>
          <div className="mb-6 flex flex-wrap items-center justify-between gap-4 rounded-xl border border-border-subtle bg-bg-surface p-5">
            <div>
              <p className="t-row">{all ? "Everything is paused" : "Everything"}</p>
              <p className="t-small mt-0.5">
                {all ? `${all.plain || all.text}${all.until ? `, until ${until(all.until)}` : ""}` : "Stops all work and kills running builds. Held merges and deploys wait."}
              </p>
            </div>
            {all ? (
              <ActBtn kind="primary" busy={busy(resumeBody("all"))} onClick={() => void run(resumeBody("all"))}>
                Resume everything
              </ActBtn>
            ) : (
              <ActBtn kind="default" busy={busy({ action: "pause", kind: "all" })} aria-expanded={sure} onClick={() => setSure(true)}>
                Pause everything
              </ActBtn>
            )}
            {sure && !all ? (
              <Confirm
                size="sm"
                className="!mt-0 w-full !bg-bg-base"
                text={`Running builds stop now and lose their progress${len ? "" : ", until you resume"}.`}
                yes="Yes, stop builds"
                onYes={() => {
                  setSure(false)
                  void run({ action: "pause", kind: "all", ...(len ? { for: len } : {}) })
                }}
                onNo={() => setSure(false)}
              />
            ) : null}
          </div>
          <ul className="rows">
            {PAUSE_KINDS.map((k) => {
              const p = on(k)
              const body = p ? resumeBody(k) : { action: "pause" as const, kind: k, ...(len ? { for: len } : {}) }
              return (
                <li key={k} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-3" data-row>
                  <span className="min-w-0">
                    <span className="text-[0.9375rem] text-text-primary">{KIND_WORDS[k]}</span>
                    <span className="t-small block">{p ? `Paused ${p.by ? `by ${p.by}` : ""}${p.until ? `, until ${until(p.until)}` : ""}` : "Running"}</span>
                  </span>
                  <ActBtn size="sm" kind="default" busy={busy(body)} onClick={() => void run(body)}>
                    {p ? "Resume" : "Pause"}
                  </ActBtn>
                </li>
              )
            })}
          </ul>
          {s.projects.length ? (
            <>
              <h3 className="t-group mb-2 mt-8">Planning by project</h3>
              <ul className="rows">
                {s.projects.map((name) => {
                  const mine = on(`planning project ${name}`),
                    globalOff = !!on("planning") || !!all
                  const body = mine ? resumeBody(`planning project ${name}`) : { action: "pause" as const, kind: "planning", project: name, ...(len ? { for: len } : {}) }
                  return (
                    <li key={name} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-3" data-row>
                      <span className="min-w-0">
                        <span className="text-[0.9375rem] text-text-primary">{name}</span>
                        <span className="t-small block">
                          {mine ? `Planning is off${mine.until ? `, until ${until(mine.until)}` : ""}` : globalOff ? "Planning is off for every project" : "Planning is on"}
                        </span>
                      </span>
                      <ActBtn size="sm" kind="default" busy={busy(body)} onClick={() => void run(body)}>
                        {mine ? "Resume planning" : "Pause planning"}
                      </ActBtn>
                    </li>
                  )
                })}
              </ul>
            </>
          ) : null}
          {other.length ? <OtherPauses list={other} /> : null}
        </>
      )}
    </Section>
  )
}

/** Project and ticket pauses: projects first, tickets by title, folded when there are many. */
function OtherPauses({ list }: { list: ReturnType<typeof pauses> }) {
  const { run, busy } = useAct()
  const tickets = useApi<{ id: number; title: string }[]>("/api/tickets")
  const [open, setOpen] = useState(false)
  const title = (scope: string) => tickets.data?.find((t) => t.id === Number(scope.slice(8)))?.title ?? scopeWords(scope)
  const projects = list.filter((p) => p.scope.startsWith("project ")),
    tks = list.filter((p) => p.scope.startsWith("ticket "))
  const row = (p: (typeof list)[number]) => (
    <li key={p.scope} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-3" data-row>
      <span className="min-w-0">
        <span className="text-[0.9375rem] text-text-primary">{p.scope.startsWith("ticket ") ? title(p.scope) : scopeWords(p.scope)}</span>
        <span className="t-small block">{p.until ? `Until ${until(p.until)}` : `Since ${shortDate(p.at)}, until you resume it`}</span>
      </span>
      <ActBtn size="sm" busy={busy(resumeBody(p.scope))} onClick={() => void run(resumeBody(p.scope))}>
        Resume
      </ActBtn>
    </li>
  )
  return (
    <>
      {projects.length ? (
        <>
          <h3 className="t-group mb-2 mt-8">Paused projects</h3>
          <ul className="rows">{projects.map(row)}</ul>
        </>
      ) : null}
      {tks.length ? (
        <>
          <button type="button" aria-expanded={open || tks.length <= 4} onClick={() => setOpen(!open)} className="mt-8 mb-2 flex items-center gap-2 t-group hover:text-text-primary">
            <ChevronRight className={`size-4 transition-transform ${open || tks.length <= 4 ? "rotate-90" : ""}`} aria-hidden />
            {plural(tks.length, "paused ticket")}
          </button>
          {open || tks.length <= 4 ? <ul className="rows">{tks.map(row)}</ul> : null}
        </>
      ) : null}
    </>
  )
}

function ConfigSection() {
  const q = useApi<Config>("/api/config")
  const [query, setQuery] = useParam("q", "")
  const [changedOnly, setChangedOnly] = useState(false)
  const c = q.data
  const groups = useMemo(() => {
    if (!c) return []
    const w = query.trim().toLowerCase()
    const hits = c.keys.filter((k) => (!changedOnly || k.changed) && (!w || k.key.toLowerCase().includes(w) || k.desc.toLowerCase().includes(w)))
    const common = (k: Key) => COMMON.some((c) => k.key === c || k.key.startsWith(`${c}.`))
    return [["common", hits.filter(common)] as const, ...SECTIONS.map((s) => [s, hits.filter((k) => k.section === s && !common(k))] as const)].filter(([, ks]) => ks.length)
  }, [c, query, changedOnly])
  return (
    <>
      <Section title="Config" id="config" count={c?.keys.length}>
        {q.error && !c ? (
          <ErrorState error={q.error} retry={() => void q.refetch()} />
        ) : !c ? (
          <Rows n={6} />
        ) : (
          <>
            <p className="t-small mb-4">
              Saved to <span className="mono">{c.file}</span>
              {c.repoFile ? (
                <>
                  {" "}
                  over <span className="mono">{c.repoFile}</span>
                </>
              ) : null}
              . Every change can be undone.
            </p>
            {c.warnings.map((w) => (
              <p key={w} className="mb-2 font-medium broken">
                {w}
              </p>
            ))}
            <div className="mb-6 flex flex-wrap items-center gap-4">
              <label className="relative min-w-0 flex-1 basis-64">
                <span className="sr-only">Search settings</span>
                <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-text-muted" aria-hidden />
                <input className="field !pl-9" type="search" placeholder="Search keys and descriptions" value={query} onChange={(e) => setQuery(e.target.value)} />
              </label>
              <label className="flex items-center gap-2 t-meta">
                <input type="checkbox" checked={changedOnly} onChange={(e) => setChangedOnly(e.target.checked)} className="size-4 accent-[var(--primary)]" />
                Only ones you changed
              </label>
            </div>
            {!groups.length ? (
              <Empty title="No setting matches.">Try another word, or clear the search.</Empty>
            ) : (
              groups.map(([s, ks]) => <ConfigGroup key={s} title={SECTION_WORDS[s] ?? s} keys={ks} open={!!query || changedOnly || s === "common"} />)
            )}
          </>
        )}
      </Section>
      {c ? (
        <Section title="Secrets" id="secrets">
          <p className="t-small mb-3">
            Kept in <span className="mono">{c.secretsFile}</span>; the dashboard never shows their values.
          </p>
          <ul className="grid gap-x-8 sm:grid-cols-2">
            {c.secrets.map((x) => (
              <li key={x.name} className="flex items-center justify-between gap-3 border-b border-border-subtle py-2.5">
                <span className="mono text-sm text-text-primary">{x.name}</span>
                <span className="text-sm text-text-secondary">{x.set ? "Set" : "Not set"}</span>
              </li>
            ))}
          </ul>
        </Section>
      ) : null}
    </>
  )
}

function ConfigGroup({ title, keys, open: start }: { title: string; keys: Key[]; open: boolean }) {
  const [open, setOpen] = useState(start)
  return (
    <div className="mb-6">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="mb-1 flex items-center gap-2 t-group hover:text-text-primary">
        <ChevronRight className={`size-4 transition-transform ${open ? "rotate-90" : ""}`} aria-hidden />
        {title}
        <span className="font-mono font-normal text-text-muted">{keys.length}</span>
      </button>
      {open ? (
        <ul className="rows">
          {keys.map((k) => (
            <ConfigRow key={k.key} k={k} />
          ))}
        </ul>
      ) : null}
    </div>
  )
}

const show = (v: unknown) => (v === undefined || v === null ? "not set" : typeof v === "string" ? v || "empty" : typeof v === "boolean" ? (v ? "on" : "off") : JSON.stringify(v))

function ConfigRow({ k }: { k: Key }) {
  const { run, busy } = useAct()
  const [draft, setDraft] = useState<string | null>(null)
  const [err, setErr] = useState("")
  const set = async (value: unknown) => {
    const r = await run({ action: "configSet", key: k.key, value })
    if (r?.ok) setDraft(null)
  }
  const save = () => {
    setErr("")
    let v: unknown = draft
    if (k.kind === "number") {
      v = Number(draft)
      if (draft === "" || Number.isNaN(v)) return setErr("Needs a number.")
    }
    if (k.kind === "list" && k.type === "list of string")
      v = draft!
        .split("\n")
        .map((x) => x.trim())
        .filter(Boolean)
    else if (k.kind === "list" || k.kind === "map") {
      try {
        v = JSON.parse(draft!)
      } catch {
        return setErr("That is not valid JSON.")
      }
    }
    void set(v)
  }
  const startEdit = () =>
    setDraft(
      k.kind === "list" && k.type === "list of string" && Array.isArray(k.value)
        ? (k.value as string[]).join("\n")
        : typeof k.value === "string"
          ? k.value
          : JSON.stringify(k.value ?? k.default, null, 2),
    )
  const long = typeof k.value === "object" && k.value !== null
  return (
    <li className="py-3.5" data-row>
      <div className="grid gap-x-6 gap-y-2 md:grid-cols-[minmax(0,1fr)_minmax(0,18rem)] md:items-start">
        <div className="min-w-0">
          <p className="mono break-all text-[0.875rem] text-text-primary">
            {k.key}
            {k.changed ? <span className="ml-2 font-sans text-xs text-text-muted">changed</span> : null}
          </p>
          {k.desc ? <p className="t-small mt-1 max-w-[65ch]">{k.desc}</p> : null}
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-2 md:justify-end">
          {k.kind === "boolean" ? (
            <ActBtn size="sm" role="switch" aria-checked={!!k.value} aria-label={k.key} busy={busy({ action: "configSet", key: k.key, value: !k.value })} onClick={() => void set(!k.value)}>
              <span className={`inline-block h-4 w-7 rounded-full p-0.5 transition-colors ${k.value ? "bg-primary" : "bg-border-strong"}`}>
                <span className={`block size-3 rounded-full bg-text-primary transition-transform ${k.value ? "translate-x-3 bg-[var(--primary-fg)]" : ""}`} />
              </span>
              {k.value ? "On" : "Off"}
            </ActBtn>
          ) : k.kind === "enum" ? (
            <select className="field !w-auto !py-1.5 text-sm" aria-label={k.key} value={String(k.value ?? "")} onChange={(e) => void set(e.target.value)}>
              {k.options?.map((o) => (
                <option key={o} value={o}>
                  {o}
                  {o === k.default ? " (default)" : ""}
                </option>
              ))}
            </select>
          ) : draft === null ? (
            <>
              {!long ? <span className="mono max-w-full truncate text-sm text-text-secondary">{show(k.value)}</span> : null}
              <ActBtn size="sm" kind="ghost" onClick={startEdit}>
                Change
              </ActBtn>
            </>
          ) : null}
          {k.changed ? (
            <ActBtn
              size="sm"
              kind="ghost"
              busy={busy({ action: "configSet", key: k.key, unset: true })}
              onClick={() => void run({ action: "configSet", key: k.key, unset: true })}
              title={`Default: ${show(k.default)}`}
            >
              Use default
            </ActBtn>
          ) : null}
        </div>
      </div>
      {long && draft === null ? <pre className="pre mt-2 max-h-40 overflow-auto">{JSON.stringify(k.value, null, 2)}</pre> : null}
      {draft !== null ? (
        <form
          className="mt-3"
          onSubmit={(e) => {
            e.preventDefault()
            save()
          }}
        >
          {k.kind === "list" || k.kind === "map" ? (
            <textarea className="field mono h-36 text-[0.8125rem]" value={draft} onChange={(e) => setDraft(e.target.value)} aria-label={k.key} autoFocus />
          ) : (
            <input
              className="field mono text-sm"
              type={k.kind === "number" ? "number" : "text"}
              min={k.min}
              max={k.max}
              step="any"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              aria-label={k.key}
              autoFocus
            />
          )}
          <p className="t-small mt-1.5">
            {k.kind === "list" && k.type === "list of string" ? "One per line. " : ""}Expects {k.type.replace(/`/g, "")}; default {show(k.default)}.
          </p>
          {err ? (
            <p className="mt-1.5 text-sm font-medium broken" role="alert">
              {err}
            </p>
          ) : null}
          <div className="mt-3 flex gap-2">
            <ActBtn size="sm" kind="primary" type="submit" onClick={save} busy={busy({ action: "configSet", key: k.key })}>
              Save
            </ActBtn>
            <Btn
              size="sm"
              kind="ghost"
              onClick={() => {
                setDraft(null)
                setErr("")
              }}
            >
              Cancel
            </Btn>
          </div>
        </form>
      ) : null}
    </li>
  )
}

function HealthSection() {
  const h = useApi<Health>("/api/health")
  const pr = useApi<Providers>("/api/providers")
  const failing = h.data?.checks.filter((c) => !c.ok) ?? []
  return (
    <Section title="Health" id="health">
      {h.error && !h.data ? (
        <ErrorState error={h.error} retry={() => void h.refetch()} />
      ) : !h.data ? (
        <Rows n={5} />
      ) : (
        <div className="grid gap-x-16 gap-y-10 lg:grid-cols-2">
          <div>
            <h3 className="t-group mb-2">{failing.length ? healthWords(failing) : `All ${h.data.checks.length} checks pass`}</h3>
            {(() => {
              const row = (c: Health["checks"][number]) => (
                <li key={c.name} className="py-2.5">
                  <div className="flex items-baseline justify-between gap-3">
                    <span className="text-[0.9375rem] inline-block text-text-primary first-letter:uppercase">
                      {c.name}
                      {!c.required ? <span className="t-small ml-2">Optional</span> : null}
                    </span>
                    <Mark state={c.ok ? "pass" : c.required ? "fail" : "wait"} word={c.ok ? "OK" : c.required ? "Failing" : WARN_ONLY.has(c.name) ? "Warning" : "Not set up"} />
                  </div>
                  <p className="t-small mt-0.5 break-words">{shortPaths(c.detail)}</p>
                  {!c.ok && c.fix ? (
                    <p className="mt-1.5 text-sm text-text-secondary">
                      Fix: <span className="mono text-[0.8125rem]">{c.fix}</span>
                    </p>
                  ) : null}
                </li>
              )
              const ok = h.data.checks.filter((c) => c.ok)
              return (
                <>
                  {failing.length ? <ul className="rows">{failing.map(row)}</ul> : null}
                  <details className="mt-2">
                    <summary className="t-meta cursor-pointer py-2 hover:text-text-primary">{plural(ok.length, "check")} OK</summary>
                    <ul className="rows">{ok.map(row)}</ul>
                  </details>
                </>
              )
            })()}
          </div>
          <div>
            <h3 className="t-group mb-2">Schedules</h3>
            <ul className="rows">
              {h.data.schedules.map((x) => (
                <li key={x.name} className="flex items-baseline justify-between gap-4 py-2.5">
                  <span className="min-w-0">
                    <span className="text-[0.9375rem] text-text-primary">{/^https?:/.test(x.what) ? x.what : x.what.replace(/^\w/, (m) => m.toUpperCase())}</span>
                    <span className="t-small block">
                      <span className="mono">{x.name}</span> · {x.when}
                    </span>
                  </span>
                  <span className="t-small shrink-0">{x.next ? `Next ${until(x.next)}` : ""}</span>
                </li>
              ))}
            </ul>
            {pr.data ? (
              <>
                <h3 className="t-group mb-2 mt-8">Model providers</h3>
                <ul className="rows">
                  {pr.data.rows.map((x) => (
                    <li key={x.id} className="flex items-baseline justify-between gap-4 py-2.5">
                      <span className="min-w-0">
                        <span className="text-[0.9375rem] text-text-primary">{x.label}</span>
                        <span className="t-small block">
                          {x.kind}
                          {x.enabled === false ? " · turned off" : ""}
                        </span>
                      </span>
                      <span className="t-small shrink-0">{x.detected ? (x.key === "unknown" ? "Installed, sign-in unknown" : `Installed, ${x.key}`) : "Not found"}</span>
                    </li>
                  ))}
                </ul>
                <p className="t-small mt-2">
                  {pr.data.routing ? "Dobby routes work across these." : "Routing across providers is off."}
                  {pr.data.hidden ? ` ${plural(pr.data.hidden, "more provider")} not detected on this Mac.` : ""}
                </p>
              </>
            ) : null}
          </div>
        </div>
      )}
    </Section>
  )
}

function Stats() {
  const q = useApi<{ text: string }>("/api/stats/show")
  const [open, setOpen] = useState(false)
  if (!q.data) return null
  const first = q.data.text.split("\n")[0]
  const rest = q.data.text.includes("\n")
  return (
    <Section title="Usage stats" id="stats">
      <p className="t-body max-w-[70ch]">{first}</p>
      {rest ? (
        <>
          <Btn className="mt-3" aria-expanded={open} onClick={() => setOpen(!open)}>
            {open ? "Hide what would be sent" : "Show what would be sent"}
          </Btn>
          {open ? <pre className="pre mt-2 max-h-96 overflow-auto">{q.data.text}</pre> : null}
        </>
      ) : null}
    </Section>
  )
}
