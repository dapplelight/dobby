// The app: who may see what (setup, signed out, read-only), the shell around every screen, the overlays and the keys.
import { Toaster } from "@dapplelight/signet-ui/components/toast"
import { Menu, Plus, Search, X } from "lucide-react"
import { NAV } from "./lib/nav.ts"
import { groupInbox } from "../design/inbox.ts"
import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from "react"
import { ActBtn, Btn, ErrorState, Rows, SignedOutPanel, useAct } from "./components/ui.tsx"
import { toast } from "@dapplelight/signet-ui/components/toast"
import { HeldBar } from "./components/HeldBar.tsx"
import { Palette } from "./components/Palette.tsx"
import { NewTicket } from "./components/NewTicket.tsx"
import { KeysSheet } from "./components/KeysSheet.tsx"
import { SignedOut, useCanAct, useLive, useSession, useSnapshot } from "./lib/api.ts"
import { pauses, projectSets } from "../design/projects.ts"
import { Link, navigate, useLocation, withProject } from "./lib/router.tsx"
import { ProjectPicker, useScoped } from "./components/ProjectPicker.tsx"
import { setUi, uiState, useUi } from "./lib/ui-store.ts"
import { Home } from "./pages/Home.tsx"

const Ticket = lazy(() => import("./pages/Ticket.tsx"))
const Work = lazy(() => import("./pages/Work.tsx"))
const Goals = lazy(() => import("./pages/Goals.tsx"))
const ActivityPage = lazy(() => import("./pages/Activity.tsx"))
const Reviews = lazy(() => import("./pages/Reviews.tsx"))
const Usage = lazy(() => import("./pages/Usage.tsx"))
const Team = lazy(() => import("./pages/Team.tsx"))
const Settings = lazy(() => import("./pages/Settings.tsx"))
const Setup = lazy(() => import("./pages/Setup.tsx"))

export function App() {
  const session = useSession()
  if (session.data?.setup)
    return (
      <Suspense
        fallback={
          <Center>
            <Rows />
          </Center>
        }
      >
        <Setup />
      </Suspense>
    )
  return <Shell />
}

const Center = ({ children }: { children: ReactNode }) => <main className="mx-auto max-w-3xl px-5 py-16">{children}</main>

/** An old address: replaced by its page today, so old links and bookmarks still land. */
function Redirect({ to }: { to: string }) {
  useEffect(() => {
    navigate(to + location.search, { replace: true })
  }, [to])
  return null
}

function route(path: string): ReactNode {
  const t = path.match(/^\/t\/(\d{1,9})\/?$/)
  if (t) return <Ticket id={Number(t[1])} />
  const old = path.match(/^\/(ticket|pr)\/(\d{1,9})\/?$/)
  if (old) return <Redirect to={old[1] === "ticket" ? `/t/${old[2]}` : "/reviews"} /> // a PR number alone does not say which repo, so its page is Reviews
  switch (path.replace(/\/+$/, "") || "/") {
    case "/":
      return <Home />
    case "/work":
      return <Work />
    case "/goals":
      return <Goals />
    case "/activity":
      return <ActivityPage />
    case "/reviews":
      return <Reviews />
    case "/usage":
      return <Usage />
    case "/team":
      return <Team />
    case "/settings":
      return <Settings />
    case "/queue":
      return <Redirect to="/work" />
    case "/spend":
      return <Redirect to="/usage" />
    case "/welcome":
      return <Redirect to="/" />
    default:
      return (
        <div>
          <h1 className="t-page">Nothing here</h1>
          <p className="t-body mt-3">
            This address is not a page of the dashboard. A ticket lives at <span className="mono">/t/</span> and its number.
          </p>
          <div className="mt-6 flex flex-wrap gap-2">
            <Link to="/" className="btn btn-primary no-underline">
              Go home
            </Link>
            <Btn onClick={() => setUi({ palette: true })}>Search tickets</Btn>
          </div>
        </div>
      )
  }
}

function Shell() {
  const snap = useSnapshot()
  const { path } = useLocation()
  useKeys()
  const title = NAV.find((n) => n.to === path)?.label ?? (path.startsWith("/t/") ? "Ticket" : "Dobby")
  useEffect(() => {
    void fetch(`/api/seen?page=${path === "/" ? "home" : path.startsWith("/t/") ? "ticket" : path.slice(1).split("/")[0]}`).catch(() => {})
  }, [path])
  useEffect(() => {
    document.title = title === "Home" ? "Dobby" : `${title} · Dobby`
  }, [title])
  if (snap.error instanceof SignedOut)
    return (
      <Center>
        <SignedOutPanel />
      </Center>
    )
  return (
    <div className="min-h-dvh lg:grid lg:grid-cols-[15rem_minmax(0,1fr)]">
      <a href="#main" className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-50 btn">
        Skip to content
      </a>
      <Sidebar />
      <MobileBar title={title} />
      <main id="main" tabIndex={-1} className="min-w-0 px-5 pt-6 pb-32 sm:px-8 lg:px-14 lg:pt-12">
        <div className="mx-auto max-w-[72rem]">
          <ReadOnlyNote />
          {snap.error && snap.data && !(snap.error instanceof SignedOut) ? (
            <div className="mb-6 flex flex-wrap items-center gap-3 rounded-lg bg-bg-surface px-4 py-2.5" role="status">
              <span className="t-meta">
                Could not refresh. Showing what Dobby sent {snap.dataUpdatedAt ? `at ${new Date(snap.dataUpdatedAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}` : "earlier"}.
              </span>
              <Btn size="sm" onClick={() => void snap.refetch()}>
                Try again
              </Btn>
            </div>
          ) : null}
          {snap.error && !(snap.error instanceof SignedOut) && !snap.data ? (
            <ErrorState error={snap.error} retry={() => void snap.refetch()} />
          ) : (
            <Suspense fallback={<Rows n={5} />}>{route(path)}</Suspense>
          )}
        </div>
      </main>
      <HeldBar />
      <Palette />
      <NewTicket />
      <KeysSheet />
      <Toaster position="bottom-right" closeButton className="max-sm:!bottom-20" />
    </div>
  )
}

function ReadOnlyNote() {
  const { can } = useCanAct()
  const s = useSession()
  if (can || !s.data) return null
  return (
    <div id="readonly-note" className="mb-8 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl bg-bg-surface px-4 py-3 text-[0.9375rem]">
      <span className="font-medium text-text-primary">Read-only.</span>
      <span className="text-text-secondary">
        Buttons are off in this browser. To act, run <code className="mono text-text-primary">dobby dashboard open</code> in a terminal.
      </span>
    </div>
  )
}

function NavList({ onPick }: { onPick?: () => void }) {
  const { path, query } = useLocation()
  const project = query.get("p")
  const snap = useScoped().data
  const { paused } = projectSets(snap)
  const needs = snap ? groupInbox(snap, paused).count : 0
  return (
    <ul className="space-y-0.5">
      {NAV.map((n) => {
        const on = n.to === "/" ? path === "/" : path.startsWith(n.to)
        return (
          <li key={n.to}>
            <Link
              to={withProject(n.to, project)}
              onClick={onPick}
              aria-current={on ? "page" : undefined}
              className={`flex h-10 items-center gap-3 rounded-lg px-3 text-[0.9375rem] font-medium no-underline transition-colors ${on ? "bg-bg-elevated text-text-primary" : "text-text-secondary hover:bg-bg-surface hover:text-text-primary"}`}
            >
              <n.icon className="size-[1.125rem] shrink-0" aria-hidden />
              <span className="flex-1">{n.label}</span>
              {n.to === "/" && needs ? (
                <span className="tnum text-[0.8125rem] font-semibold text-text-primary" aria-label={`${needs} need you`}>
                  {needs}
                </span>
              ) : null}
            </Link>
          </li>
        )
      })}
    </ul>
  )
}

function Sidebar() {
  return (
    <div className="hidden border-r border-border-subtle lg:block">
      <aside className="sticky top-0 flex h-dvh flex-col gap-6 px-4 py-6">
        <Link to="/" className="flex items-center gap-2.5 px-3 no-underline" aria-label="Dobby home">
          <img src="/favicon.svg" alt="" className="size-6" />
          <span className="text-[1.0625rem] font-semibold tracking-tight">Dobby</span>
        </Link>
        <div className="flex flex-col gap-2 px-1">
          <ProjectPicker className="w-full" />
          <NewTicketButton />
          <button
            type="button"
            onClick={() => setUi({ palette: true })}
            className="flex h-9 items-center gap-2.5 rounded-lg px-2 text-sm text-text-muted hover:bg-bg-surface hover:text-text-secondary"
          >
            <Search className="size-4" aria-hidden />
            <span className="flex-1 text-left">Search or run</span>
            <span className="kbd">⌘K</span>
          </button>
        </div>
        <nav aria-label="Main">
          <NavList />
        </nav>
        <div className="mt-auto px-2">
          <StatusFoot />
        </div>
      </aside>
    </div>
  )
}

function NewTicketButton({ compact }: { compact?: boolean }) {
  const { can } = useCanAct()
  return compact ? (
    <ActBtn kind="primary" className="btn-icon" aria-label="New ticket" onClick={() => setUi({ newTicket: {} })}>
      <Plus className="size-5" aria-hidden />
    </ActBtn>
  ) : (
    <ActBtn kind="primary" className="w-full justify-start" onClick={() => setUi({ newTicket: {} })}>
      <Plus className="size-4" aria-hidden />
      <span className="flex-1 text-left">New ticket</span>
      {can ? <span className="kbd !border-current/30 !text-current/70">N</span> : <span className="t-small">Read-only</span>}
    </ActBtn>
  )
}

/** Bottom of the sidebar: is the page live, and is anything paused. */
/** "· updated 40 s ago", shown while polling, so the age of what is on screen is plain. */
function Updated({ at }: { at: number }) {
  const [, tick] = useState(0)
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 10_000)
    return () => clearInterval(t)
  }, [])
  if (!at) return null
  const s = Math.round((Date.now() - at) / 1000)
  return <span>· updated {s < 60 ? `${Math.max(s, 1)} s` : `${Math.round(s / 60)} min`} ago</span>
}

function StatusFoot() {
  const live = useLive()
  const q = useSnapshot(),
    snap = q.data,
    updated = q.dataUpdatedAt
  const p = pauses(snap)
  const all = p.find((x) => x.scope === "all" || x.scope === "everything" || x.scope === "builders")
  return (
    <div className="space-y-2 text-[0.8125rem] text-text-muted">
      {all ? <p className="font-medium text-text-primary">{all.scope === "builders" ? "Builders are paused" : "Everything is paused"}</p> : null}
      <p className="max-lg:hidden">
        <button type="button" className="hover:text-text-primary" onClick={() => setUi({ help: true })}>
          Keyboard shortcuts <span className="kbd">?</span>
        </button>
      </p>
      <p>
        <a href="https://dobby.dapplelight.in/docs" target="_blank" rel="noreferrer" className="no-underline hover:text-text-primary">
          How Dobby works (docs)
        </a>
      </p>
      <p className="flex items-center gap-2">
        {live === "live" ? (
          <>
            <span className="live-dot !size-1.5" aria-hidden />
            Live
          </>
        ) : live === "polling" ? (
          <>
            Reconnecting, refreshing every 15 s<Updated at={updated} />
          </>
        ) : (
          "Connecting"
        )}
      </p>
    </div>
  )
}

/** Phones: the live state stays on screen in the top bar (the sidebar foot is inside the closed menu). */
function LiveMark() {
  const live = useLive()
  return live === "live" ? (
    <span className="live-dot !size-1.5 shrink-0" role="img" aria-label="Live" title="Live: updates arrive as they happen" />
  ) : (
    <span className="t-small shrink-0" role="status">
      {live === "polling" ? "Reconnecting" : "Connecting"}
    </span>
  )
}

function MobileBar({ title }: { title: string }) {
  const ui = useUi()
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const d = ref.current
    if (!d) return
    if (ui.nav && !d.open) d.showModal()
    if (!ui.nav && d.open) d.close()
  }, [ui.nav])
  return (
    <>
      <header className="sticky top-0 z-30 flex h-14 items-center gap-2 border-b border-border-subtle bg-bg-base/95 px-3 backdrop-blur lg:hidden">
        <Btn kind="ghost" className="btn-icon" aria-label="Menu" onClick={() => setUi({ nav: true })}>
          <Menu className="size-5" aria-hidden />
        </Btn>
        {/* On phones the project switcher takes the top bar; the page's own title is the h1 below. */}
        <div className="min-w-0 flex-1">
          <ProjectPicker className="w-full max-w-[15rem] !h-10" />
        </div>
        <LiveMark />
        <Btn kind="ghost" className="btn-icon" aria-label="Search or run" onClick={() => setUi({ palette: true })}>
          <Search className="size-5" aria-hidden />
        </Btn>
        <NewTicketButton compact />
      </header>
      <dialog
        ref={ref}
        onClose={() => setUi({ nav: false })}
        onClick={(e) => {
          if (e.target === ref.current) setUi({ nav: false })
        }}
        className="m-0 h-dvh max-h-none w-[18rem] max-w-[85vw] bg-bg-base p-0 text-text-primary backdrop:bg-black/60 lg:hidden"
        aria-label="Menu"
      >
        <div className="flex h-full flex-col gap-6 px-4 py-4">
          <div className="flex items-center justify-between px-2">
            <span className="flex items-center gap-2.5">
              <img src="/favicon.svg" alt="" className="size-6" />
              <span className="text-[1.0625rem] font-semibold">Dobby</span>
            </span>
            <Btn kind="ghost" className="btn-icon" aria-label="Close menu" onClick={() => setUi({ nav: false })}>
              <X className="size-5" aria-hidden />
            </Btn>
          </div>
          <nav aria-label="Main">
            <NavList onPick={() => setUi({ nav: false })} />
          </nav>
          <div className="mt-auto px-2 pb-2">
            <StatusFoot />
          </div>
        </div>
      </dialog>
    </>
  )
}

// ── Keys ─────────────────────────────────────────────────────────────────────
const typing = (t: EventTarget | null) => t instanceof HTMLElement && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))
function useKeys() {
  const snap = useSnapshot().data
  const { undo } = useAct()
  const { can, why } = useCanAct()
  const latest = useRef(snap)
  latest.current = snap
  const auth = useRef({ can, why })
  auth.current = { can, why }
  useEffect(() => {
    let g = 0
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || typing(e.target)) return
      const ui = uiState()
      if (ui.palette || ui.newTicket || ui.help || ui.nav || document.querySelector("dialog[open],[role=dialog]")) return
      const k = e.key
      if (Date.now() - g < 1200) {
        // g then a letter: go to a screen
        g = 0
        const n = NAV.find((x) => x.key === k.toLowerCase())
        if (n) {
          e.preventDefault()
          navigate(withProject(n.to))
        }
        return
      }
      if (k === "g") {
        g = Date.now()
        return
      }
      if (k === "/") {
        e.preventDefault()
        setUi({ palette: true })
        return
      }
      if (k === "n") {
        e.preventDefault()
        if (auth.current.can) setUi({ newTicket: {} })
        else toast(auth.current.why)
        return
      }
      if (k === "?") {
        e.preventDefault()
        setUi({ help: true })
        return
      }
      if (k === "u" || k === "z") {
        const h = latest.current?.held.filter((x) => x.state === "held").sort((a, b) => b.runsAt - a.runsAt)[0]
        if (h) {
          e.preventDefault()
          void undo(h.actionId)
        }
        return
      }
      if (k === "j" || k === "k" || (k === "ArrowDown" && (e.target as HTMLElement)?.closest?.("[data-row]")) || (k === "ArrowUp" && (e.target as HTMLElement)?.closest?.("[data-row]"))) {
        const rows = [...document.querySelectorAll<HTMLElement>("main [data-row]")].filter((r) => r.offsetParent)
        if (!rows.length) return
        e.preventDefault()
        const i = rows.indexOf(document.activeElement?.closest("[data-row]") as HTMLElement)
        const next = rows[k === "j" || k === "ArrowDown" ? Math.min(rows.length - 1, i + 1) : Math.max(0, i < 0 ? 0 : i - 1)]
        next.focus()
        next.scrollIntoView({ block: "nearest" })
        return
      }
      // A letter that a button on the focused row (or the page's own actions) claims: m merge, r retry, a answer, d deploy...
      if (/^[a-z]$/.test(k)) {
        const scope = document.activeElement?.closest("[data-row]") ?? document.querySelector("[data-page-actions]")
        const b = scope?.querySelector<HTMLButtonElement>(`button[data-key="${k}"]`)
        if (b) {
          e.preventDefault()
          b.click()
        }
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [undo])
}
