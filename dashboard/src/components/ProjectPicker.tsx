// Project scope for the whole dashboard. The switcher sits at the top of the sidebar (in the page header on phones):
// "All projects" or any set of projects, active first, paused under their own heading, searchable, open tickets per project.
// The choice lives in ?p=dobby,shop; nav links, keys and the palette carry it, and every page reads it through useScope().
import { openByProject } from "../../design/counts.ts"
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@dapplelight/signet-ui/components/command"
import { Popover, PopoverContent, PopoverTrigger } from "@dapplelight/signet-ui/components/popover"
import { Check, ChevronDown, X } from "lucide-react"
import { useMemo, useState, type ReactNode } from "react"
import { projectSets, scopeLabel, scopeSnapshot } from "../../design/projects.ts"
import { useSnapshot } from "../lib/api.ts"
import { Link, useLocation, useParam } from "../lib/router.tsx"

/** The chosen projects. `list` empty means all; `one` is the name when exactly one is chosen. */
export function useScope() {
  const [raw, setRaw] = useParam("p", "")
  const names = useSnapshot().data?.projects
  return useMemo(() => {
    // a name that is not a project (?p=bogus) is dropped; with none left the page shows all projects and says so
    const asked = raw.split(",").filter(Boolean),
      known = names ? new Set(names) : null
    const list = known ? asked.filter((p) => known.has(p)) : asked
    const set = new Set(list)
    return {
      list,
      any: list.length > 0,
      unknown: known ? asked.filter((p) => !known.has(p)) : [],
      one: list.length === 1 ? list[0] : "",
      label: scopeLabel(list),
      has: (p: string | null | undefined) => !list.length || set.has(p ?? ""),
      set: (xs: string[]) => setRaw(xs.join(",")),
    }
  }, [raw, names]) // eslint-disable-line react-hooks/exhaustive-deps
}

/** The live snapshot, cut to the chosen projects. */
export function useScoped() {
  const q = useSnapshot()
  const scope = useScope()
  const data = useMemo(() => (q.data ? scopeSnapshot(q.data, scope.list) : undefined), [q.data, scope.list])
  return { ...q, data, scope }
}

/** A project name that drills into this page scoped to that one project. */
/** `heading`: a group or row title, underlined only on hover and focus so headings stay calm. */
export function ProjectLink({ project, className = "", children, heading }: { project: string; className?: string; children?: ReactNode; heading?: boolean }) {
  const { path, query } = useLocation()
  const q = new URLSearchParams(query)
  if (q.get("p") === project) return <span className={className}>{children ?? project}</span>
  q.set("p", project)
  return (
    <Link
      to={`${path}?${q.toString().replace(/%2C/g, ",")}`}
      className={`${heading ? "link-heading underline decoration-text-muted/40" : "underline decoration-text-muted/40 hover:decoration-current"} underline-offset-4 hover:text-text-primary ${className}`}
      title={`Show only ${project}`}
    >
      {children ?? project}
    </Link>
  )
}

/** The scope shown beside a page title, with a way back to all projects. */
export function ScopeChip() {
  const scope = useScope()
  if (!scope.any) return scope.unknown.length ? <span className="t-small">Unknown project: {scope.unknown.join(", ")}. Showing all.</span> : null
  return (
    <span className="inline-flex h-8 items-center gap-1 rounded-full border border-border-strong pl-3 pr-1 text-[0.9375rem] font-medium text-text-primary">
      {scope.label}
      <button
        type="button"
        className="inline-flex size-6 items-center justify-center rounded-full text-text-muted hover:bg-bg-elevated hover:text-text-primary"
        aria-label="Show all projects"
        onClick={() => scope.set([])}
      >
        <X className="size-3.5" aria-hidden />
      </button>
    </span>
  )
}

export function ProjectPicker({ className = "" }: { className?: string }) {
  const scope = useScope()
  const [open, setOpen] = useState(false)
  const [q, setQ] = useState("")
  const s = useSnapshot().data
  if (!s) return null
  const sets = projectSets(s)
  const count = openByProject(s) // the same open-ticket count Team shows
  const hit = (p: string) => !q.trim() || p.toLowerCase().includes(q.trim().toLowerCase())
  const byName = [...sets.all].sort((a, b) => a.localeCompare(b, "en", { sensitivity: "base" }))
  const active = byName.filter((p) => !sets.paused.has(p) && hit(p)),
    paused = byName.filter((p) => sets.paused.has(p) && hit(p))
  const chosen = new Set(scope.list)
  // Enter or a click ticks a project in or out; "Only" (or a click on All projects) replaces the set and closes.
  const toggle = (p: string) => {
    if (!p) return only("")
    chosen.has(p) ? chosen.delete(p) : chosen.add(p)
    scope.set(byName.filter((x) => chosen.has(x)))
  }
  const only = (p: string) => {
    scope.set(p ? [p] : [])
    setOpen(false)
    setQ("")
  }
  const item = (p: string, label = p) => {
    const on = p ? chosen.has(p) : !scope.any
    return (
      <CommandItem key={p || "all"} value={p || "all"} label={label} className="group/item min-h-10 rounded-lg px-3 py-2 data-highlighted:bg-bg-elevated" aria-checked={on} role="menuitemcheckbox">
        <span className={`flex size-4 shrink-0 items-center justify-center rounded-[4px] border ${on ? "border-text-primary bg-text-primary text-bg-base" : "border-border-strong"}`} aria-hidden>
          {on ? <Check className="size-3" strokeWidth={3} /> : null}
        </span>
        <span className="min-w-0 flex-1 truncate text-[0.9375rem] text-text-primary">{label}</span>
        {p ? (
          <button
            type="button"
            tabIndex={-1}
            className="hidden rounded px-1.5 text-[0.8125rem] text-text-secondary hover:bg-bg-surface hover:text-text-primary group-hover/item:inline group-data-highlighted/item:inline"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation()
              e.preventDefault()
              only(p)
            }}
          >
            Only
          </button>
        ) : null}
        <span className="tnum text-[0.8125rem] text-text-muted group-hover/item:hidden group-data-highlighted/item:hidden">
          {p ? (count.get(p) ?? 0) : [...count.values()].reduce((a, b) => a + b, 0)}
        </span>
      </CommandItem>
    )
  }
  return (
    <Popover
      open={open}
      onOpenChange={(o) => {
        setOpen(o)
        if (!o) setQ("")
      }}
    >
      <PopoverTrigger asChild>
        <button type="button" className={`btn justify-between ${className}`} aria-label={`Projects: ${scope.label}`}>
          <span className="truncate">{scope.label}</span>
          <ChevronDown className="size-4 text-text-muted" aria-hidden />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="overlay w-[min(18rem,calc(100vw-2rem))] border-0 p-0">
        <Command query={q} onQueryChange={setQ} filter={false} onAction={(v) => toggle(v === "all" ? "" : v)} className="bg-transparent">
          <CommandInput aria-label="Search projects" placeholder="Search projects" wrapperClassName="h-11 px-3 border-border-default" className="h-11 text-[0.9375rem] !outline-none" />
          <CommandList className="max-h-[min(70vh,26rem)] p-1.5 pb-8 [mask-image:linear-gradient(to_bottom,black_calc(100%-2.5rem),transparent)]">
            <CommandEmpty className="px-3 py-6 text-left text-sm text-text-secondary">No project matches.</CommandEmpty>
            {!q.trim() ? item("", "All projects") : null}
            {active.length ? <CommandGroup heading="Active">{active.map((p) => item(p))}</CommandGroup> : null}
            {paused.length ? <CommandGroup heading="Paused">{paused.map((p) => item(p))}</CommandGroup> : null}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  )
}
