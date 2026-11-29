// ⌘K: go to a screen, run an action, or find any ticket (shipped and declined too) or setting.
import { CommandDialog, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList, CommandShortcut } from "@dapplelight/signet-ui/components/command"
import { useMemo, useState } from "react"
import { statusWord } from "../../design/format.ts"
import { useApi, useCanAct, useSnapshot, type ConfigView } from "../lib/api.ts"
import { NAV } from "../lib/nav.ts"
import { navigate, withProject } from "../lib/router.tsx"
import { setUi, useUi } from "../lib/ui-store.ts"
import { toast } from "@dapplelight/signet-ui/components/toast"
import { useAct } from "./ui.tsx"

const ON_SCREEN: Record<string, string> = {
  "/": "what needs you, deploys, stuck tickets, plan limits, health",
  "/work": "queue, backlog, next picks, ideas",
  "/goals": "goals, milestones, progress",
  "/activity": "merges, reviews, problems, failed deploys, history",
  "/reviews": "pull request reviews, findings, accuracy",
  "/usage": "plan, limits, spend, cost per ticket",
  "/team": "projects, roles, models, instructions",
  "/settings": "pauses, health, config, secrets, deploys, notifications",
}
const SETTINGS_TABS = [
  ["pauses", "Pauses", "pause or resume builders, reviews, merges, deploys"],
  ["health", "Health", "checks, schedules, providers"],
  ["config", "Config and secrets", "config keys, deploy settings, notifications, secrets"],
  ["stats", "Usage stats", "what is sent, opt out"],
] as const

type Item = { value: string; label: string; hint?: string; key?: string; run: () => void }
const match = (q: string, ...hay: (string | undefined)[]) => {
  const s = hay.join(" ").toLowerCase()
  return q
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((w) => s.includes(w))
}

export function Palette() {
  const { palette } = useUi()
  const [q, setQ] = useState("")
  const { can, why } = useCanAct()
  const { run } = useAct()
  const snap = useSnapshot().data
  const tickets = useApi<{ id: number; ref: string; title: string; status: string }[]>(palette ? "/api/tickets" : null)
  const config = useApi<ConfigView>(palette && q.length > 1 ? "/api/config" : null)
  const go = (to: string) => () => navigate(to)
  const anyPaused = (snap?.pause as unknown[] | undefined)?.length

  const groups = useMemo(() => {
    // Screens carry what is on them, so "deploy" or "limits" finds the screen; Settings tabs and config groups are their own entries.
    const screens: Item[] = [
      ...NAV.map((n) => ({ value: `go:${n.to}`, label: `Go to ${n.label}`, hint: ON_SCREEN[n.to], key: `G ${n.key.toUpperCase()}`, run: () => navigate(withProject(n.to)) })),
      ...SETTINGS_TABS.map(([tab, label, words]) => ({ value: `go:settings:${tab}`, label: `Settings: ${label}`, hint: words, run: () => navigate(`/settings?tab=${tab}`) })),
    ]
    const deploys = (snap?.inbox.rows ?? []).filter((r) => r.kind === "deploy")
    const actions: Item[] = [
      can
        ? { value: "act:new", label: "New ticket", key: "N", run: () => setUi({ newTicket: q.length > 3 && !/^new/i.test(q) ? { title: q } : {} }) }
        : { value: "act:new", label: "New ticket", hint: why, run: () => toast(why) }, // read-only: says why instead of opening a form that cannot send
      ...(can
        ? [
            { value: "act:pause-builders", label: "Pause builders", hint: "Nothing new starts; running builds finish their step", run: () => void run({ action: "pauseTeam" }) },
            ...(anyPaused ? [{ value: "act:resume-all", label: "Resume everything", hint: "Opens Pauses: held merges and deploys are released", run: () => navigate("/settings?tab=pauses") }] : []),
          ]
        : []),
      ...(can
        ? deploys.map((r) => ({
            value: `act:deploy:${r.project}`,
            label: `Retry deploy: ${r.project}`,
            hint: `${r.status}. Held 8 s with Undo`,
            run: () => void run({ action: "deploy", project: r.project }),
          }))
        : []),
      { value: "act:keys", label: "Show keys", key: "?", run: () => setUi({ help: true }) },
    ]
    const id = Number(q.replace(/^#/, ""))
    const ts =
      q.trim().length < 2
        ? []
        : (tickets.data ?? [])
            .filter((t) => (id && t.id === id) || match(q, t.title, t.ref))
            .slice(0, 12)
            .map((t) => ({ value: `t:${t.id}`, label: t.title, hint: `${t.ref} · ${statusWord(t.status)}`, run: go(`/t/${t.id}`) }))
    const keys =
      q.trim().length < 2
        ? []
        : (config.data?.keys ?? [])
            .filter((k) => match(q, k.key, k.desc))
            .slice(0, 6)
            .map((k) => ({ value: `cfg:${k.key}`, label: k.key, hint: k.desc.slice(0, 90), run: go(`/settings?q=${encodeURIComponent(k.key)}`) }))
    const f = (xs: Item[]) => (q.trim() ? xs.filter((x) => match(q, x.label, x.hint)) : xs)
    return [
      ["Actions", f(actions)],
      ["Screens", f(screens)],
      ["Tickets", ts],
      ["Settings", keys],
    ] as [string, Item[]][]
  }, [q, tickets.data, config.data, can, anyPaused, snap]) // eslint-disable-line react-hooks/exhaustive-deps

  const all = groups.flatMap(([, xs]) => xs)
  return (
    <CommandDialog
      open={palette}
      onOpenChange={(o) => {
        setUi({ palette: o })
        if (!o) setQ("")
      }}
      title="Search or run"
      description="Find a ticket, a screen, a setting or an action."
      query={q}
      onQueryChange={(v) => setQ(v)}
      filter={false}
      onAction={(v) => all.find((x) => x.value === v)?.run()}
      contentClassName="overlay !top-[14vh] !translate-y-0 max-w-[min(40rem,calc(100%-2rem))] sm:!max-w-[40rem] p-0 overflow-hidden"
    >
      <CommandInput
        aria-label="Search tickets, screens, settings and actions"
        placeholder="Search tickets, screens, settings…"
        wrapperClassName="h-14 px-4 border-border-default focus-within:border-primary"
        className="h-14 text-[1rem] !outline-none !ring-0 focus-visible:!ring-0 focus-visible:!outline-none"
      />
      <CommandList className="max-h-[min(60vh,28rem)] p-2">
        <CommandEmpty className="px-3 py-8 text-left text-[0.9375rem] text-text-secondary">{tickets.isLoading ? "Loading tickets…" : "Nothing matches. Press N to file it as a ticket."}</CommandEmpty>
        {groups.map(([name, xs]) =>
          xs.length ? (
            <CommandGroup key={name} heading={name} className="[&_[data-slot=command-group-label]]:px-3 [&>*:first-child]:px-3 [&>*:first-child]:text-[0.8125rem]">
              {xs.map((x) => (
                <CommandItem key={x.value} value={x.value} label={x.label} className="min-h-11 rounded-lg px-3 py-2 data-highlighted:bg-bg-elevated">
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[0.9375rem] text-text-primary">{x.label}</span>
                    {x.hint ? <span className="block truncate text-[0.8125rem] text-text-muted">{x.hint}</span> : null}
                  </span>
                  {x.key ? <CommandShortcut className="mono text-[0.75rem] tracking-normal">{x.key}</CommandShortcut> : null}
                </CommandItem>
              ))}
            </CommandGroup>
          ) : null,
        )}
      </CommandList>
    </CommandDialog>
  )
}
