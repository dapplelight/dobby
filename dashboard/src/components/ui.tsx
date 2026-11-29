// The small parts every screen uses: buttons that know whether this browser may act, sections, folds, meters, empty and error states.
import { useQueryClient } from "@tanstack/react-query"
import { toast } from "@dapplelight/signet-ui/components/toast"
import { AlertTriangle, Check, CircleDashed, GitMerge, Loader2, X } from "lucide-react"
import { useState, type ButtonHTMLAttributes, type ReactNode } from "react"
import { postAction, SignedOut, useCanAct, type ActionBody } from "../lib/api.ts"
import { navigate } from "../lib/router.tsx"
import { ScopeChip } from "./ProjectPicker.tsx"

type BtnKind = "primary" | "default" | "ghost" | "broken"
const cls = (kind: BtnKind, size?: "sm") => `btn ${kind === "default" ? "" : `btn-${kind}`} ${size === "sm" ? "btn-sm" : ""}`

/** A button that runs an action. While this browser cannot act it stays visible, greyed, and says why. */
export function ActBtn({
  kind = "default",
  size,
  busy,
  children,
  onClick,
  needsAuth = true,
  keyHint,
  ...p
}: ButtonHTMLAttributes<HTMLButtonElement> & { kind?: BtnKind; size?: "sm"; busy?: boolean; needsAuth?: boolean; keyHint?: string }) {
  const { can, why } = useCanAct()
  const off = (needsAuth && !can) || busy || p.disabled
  return (
    <button
      type="button"
      {...p}
      disabled={undefined}
      aria-disabled={off || undefined}
      title={needsAuth && !can ? why : p.title}
      aria-describedby={needsAuth && !can ? "readonly-note" : undefined}
      data-readonly={needsAuth && !can ? "" : undefined}
      className={`${cls(kind, size)} ${p.className ?? ""}`}
      onClick={(e) => {
        if (off) {
          if (needsAuth && !can) toast(why)
          return
        }
        onClick?.(e)
      }}
    >
      {busy ? <Loader2 className="size-4 animate-spin" aria-hidden /> : null}
      {children}
      {keyHint ? (
        <span className="kbd hidden md:inline-flex" aria-hidden>
          {keyHint}
        </span>
      ) : null}
    </button>
  )
}
export const Btn = (p: ButtonHTMLAttributes<HTMLButtonElement> & { kind?: BtnKind; size?: "sm" }) => <ActBtn needsAuth={false} {...p} />

/** Runs one POST /api/action: a toast with the server's own line, Undo where the server can undo, then fresh data. */
export function useAct() {
  const qc = useQueryClient()
  const { can, why } = useCanAct()
  const [busy, setBusy] = useState<string | null>(null)
  const run = async (body: ActionBody, o: { quiet?: boolean } = {}) => {
    if (!can) {
      toast(why)
      return null
    }
    const key = JSON.stringify(body)
    setBusy(key)
    try {
      const r = await postAction(body)
      if (!r.ok) toast.error(r.message)
      else if (r.actionId && r.runsAt) {
        /* held: the held bar shows it with Undo */
      } else if (r.actionId) toast.success(r.message, { duration: 10_000, action: { label: "Undo", onClick: () => void undo(r.actionId!) } })
      else if (!o.quiet) toast.success(r.message)
      void qc.invalidateQueries()
      return r
    } finally {
      setBusy(null)
    }
  }
  const undo = async (actionId: string) => {
    const r = await postAction({ action: "undo", actionId })
    if (r.ok) toast.success(r.message)
    else toast.error(r.message)
    void qc.invalidateQueries()
  }
  return { run, undo, busy: (body: ActionBody) => busy === JSON.stringify(body), anyBusy: busy !== null }
}

export function PageHeader({ title, sub, actions }: { title: ReactNode; sub?: ReactNode; actions?: ReactNode }) {
  return (
    <header className="mb-10 flex flex-wrap items-end justify-between gap-x-6 gap-y-4">
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <h1 className="t-page">{title}</h1>
          <ScopeChip />
        </div>
        {sub ? <div className="t-body mt-2 max-w-[70ch]">{sub}</div> : null}
      </div>
      {actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
    </header>
  )
}

/** A titled block. `quiet` is for side columns: a smaller heading and tighter spacing, so the main column reads first. */
export function Section({
  title,
  count,
  aside,
  children,
  id,
  className = "",
  quiet,
}: {
  title: ReactNode
  count?: number | string
  aside?: ReactNode
  children: ReactNode
  id?: string
  className?: string
  quiet?: boolean
}) {
  return (
    <section className={`${quiet ? "mb-10" : "mb-14"} ${className}`} aria-labelledby={id}>
      <div className={`${quiet ? "mb-3" : "mb-4"} flex flex-wrap items-baseline justify-between gap-x-4 gap-y-2`}>
        <h2 id={id} className={quiet ? "t-group" : "t-section"}>
          {title}
          {count !== undefined ? <span className="tnum ml-2.5 font-normal text-text-muted">{count}</span> : null}
        </h2>
        {aside ? <div className="flex flex-wrap items-center gap-2">{aside}</div> : null}
      </div>
      {children}
    </section>
  )
}

/** One plain sentence, the full text folded away and shown once. */
export function Fold({ summary, full, label = "Show full text", mono = true }: { summary?: ReactNode; full: string | null | undefined; label?: string; mono?: boolean }) {
  const [open, setOpen] = useState(false)
  if (!full?.trim()) return summary ? <div className="t-body">{summary}</div> : null
  return (
    <div>
      {summary ? <div className="t-body">{summary}</div> : null}
      <button
        type="button"
        className="mt-1.5 text-sm font-medium text-text-secondary underline decoration-border-strong underline-offset-4 hover:text-text-primary"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {open ? "Hide full text" : label}
      </button>
      {open ? <div className={`mt-3 ${mono ? "pre" : "prose-plain"}`}>{full}</div> : null}
    </div>
  )
}

/** A bar with its own words: "18% used", and a mark labelled where Dobby stops. */
export function Meter({ label, used, cap, max = 100, note, broken }: { label: string; used: number; cap?: number | null; max?: number; note?: ReactNode; broken?: boolean }) {
  const w = (v: number) => `${Math.max(0, Math.min(100, (v / max) * 100))}%`
  return (
    <div>
      <div className="mb-2 flex items-baseline justify-between gap-3">
        <span className="min-w-0 truncate text-[0.9375rem] font-medium text-text-primary">{label}</span>
        <span className="t-meta tnum shrink-0">
          <span className={`font-semibold ${broken ? "broken" : "text-text-primary"}`}>{Math.round(used)}%</span>
          {cap != null ? <> of {cap}%</> : null}
        </span>
      </div>
      <div
        className="meter"
        role="meter"
        aria-label={label}
        aria-valuenow={Math.round(used)}
        aria-valuemin={0}
        aria-valuemax={max}
        aria-valuetext={`${Math.round(used)}% used${cap != null ? `, Dobby pauses new work at ${cap}%` : ""}`}
      >
        <div className={`fill ${broken ? "is-broken" : ""}`} style={{ width: w(used) }} />
        {cap != null && cap < max ? <div className="cap" style={{ left: w(cap) }} title={`Dobby pauses new work at ${cap}%`} /> : null}
      </div>
      {note ? <div className="t-small mt-2">{note}</div> : null}
    </div>
  )
}

export function Empty({ title, children, action }: { title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="max-w-[60ch] py-2">
      <p className="text-[1.0625rem] font-medium text-text-primary">{title}</p>
      {children ? <div className="t-body mt-1">{children}</div> : null}
      {action ? <div className="mt-4">{action}</div> : null}
    </div>
  )
}

/** The one in-place confirm: what will happen, the action in words, Cancel. Esc or Cancel closes it. */
export function Confirm({ text, yes, onYes, onNo, size, className = "" }: { text: ReactNode; yes: string; onYes: () => void; onNo: () => void; size?: "sm"; className?: string }) {
  return (
    <div
      role="alertdialog"
      aria-label={yes}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation()
          onNo()
        }
      }}
      className={`flex flex-wrap items-center gap-2 rounded-lg bg-bg-surface ${size ? "mt-3 px-3 py-2" : "mt-5 max-w-[48rem] gap-3 px-4 py-3"} ${className}`}
    >
      <span className={`${size ? "t-meta" : "t-body text-text-primary"} flex-1`}>{text}</span>
      <ActBtn size={size} kind="primary" autoFocus onClick={onYes}>
        {yes}
      </ActBtn>
      <Btn size={size} kind="ghost" onClick={onNo}>
        Cancel
      </Btn>
    </div>
  )
}

export function ErrorState({ error, retry }: { error: unknown; retry?: () => void }) {
  if (error instanceof SignedOut) return <SignedOutPanel />
  const msg = error instanceof Error ? error.message : String(error)
  return (
    <div className="max-w-[60ch] py-2" role="alert">
      <p className="flex items-center gap-2 text-[1.0625rem] font-medium broken">
        <AlertTriangle className="size-4.5" aria-hidden /> This part did not load.
      </p>
      <p className="t-body mt-1">
        {/fetch|network|load failed|ECONNREFUSED/i.test(msg)
          ? "Could not reach the dashboard server. Is Dobby still running? Start it with dobby dashboard open."
          : /\b5\d\d\b/.test(msg)
            ? "The dashboard server hit an error. Try again; if it repeats, run dobby doctor in a terminal."
            : msg.split("\n")[0].slice(0, 200)}
      </p>
      {retry ? (
        <Btn className="mt-4" onClick={retry}>
          Try again
        </Btn>
      ) : null}
    </div>
  )
}

export function SignedOutPanel() {
  const [copied, setCopied] = useState(false)
  return (
    <div className="max-w-[56ch] py-6">
      <h1 className="t-page">This browser is signed out</h1>
      <p className="t-body mt-3">Dobby shows your tickets only to a browser you signed in from the terminal. Run this on the machine Dobby runs on, then reload.</p>
      <div className="mt-6 flex flex-wrap items-center gap-3">
        <code className="rounded-lg bg-bg-surface px-4 py-2.5 font-mono text-[0.9375rem] text-text-primary">dobby dashboard open</code>
        <Btn
          onClick={() => {
            void navigator.clipboard?.writeText("dobby dashboard open").then(() => setCopied(true))
          }}
        >
          {copied ? "Copied" : "Copy"}
        </Btn>
        <Btn kind="ghost" onClick={() => location.reload()}>
          Reload
        </Btn>
      </div>
      <p className="t-small mt-6">
        On a phone, run <span className="mono">dobby dashboard link --host &lt;your tunnel&gt;</span> and open the link it prints.
      </p>
    </div>
  )
}

export function Rows({ n = 4 }: { n?: number }) {
  return (
    <div aria-busy="true" aria-label="Loading" className="space-y-5 py-2">
      {Array.from({ length: n }, (_, i) => (
        <div key={i}>
          <div className="skeleton h-5" style={{ width: `${70 - i * 9}%` }} />
          <div className="skeleton mt-2 h-4 w-1/3" />
        </div>
      ))}
    </div>
  )
}

/** A check or step result as an icon and a word: never colour alone. */
export function Mark({ state, word }: { state: "pass" | "fail" | "wait" | "run" | "merged"; word?: string }) {
  const map = {
    pass: [Check, "Passed", "st-pass"],
    fail: [X, "Failed", "broken"],
    wait: [CircleDashed, "Not yet", "st-wait"],
    run: [Loader2, "Running", "text-text-primary"],
    merged: [GitMerge, "Merged", "st-merged"],
  } as const
  const [Icon, w, c] = map[state]
  return (
    <span className={`inline-flex items-center gap-1.5 text-sm ${c}`}>
      <Icon className={`size-4 ${state === "run" ? "animate-spin" : ""}`} aria-hidden />
      {word ?? w}
    </span>
  )
}

export function TicketLink({ id, children, className = "" }: { id: number; children: ReactNode; className?: string }) {
  return (
    <a
      href={`/t/${id}`}
      className={className}
      onClick={(e) => {
        if (e.button || e.metaKey || e.ctrlKey || e.shiftKey) return
        e.preventDefault()
        navigate(`/t/${id}`)
      }}
    >
      {children}
    </a>
  )
}

/** The id as a small mono suffix: the title is the name. */
export const Ref = ({ project, id }: { project?: string; id?: number | null }) => (
  <span className="t-meta">
    {project}
    {id ? <span className="mono ml-1.5 text-[0.8125rem] text-text-muted">#{id}</span> : null}
  </span>
)

/** A terminal command the owner can copy, for when the dashboard has nothing more to show. */
export function CopyCmd({ cmd, className }: { cmd: string; className?: string }) {
  const [done, setDone] = useState(false)
  return (
    <Btn
      size="sm"
      kind="ghost"
      className={className}
      title={cmd}
      aria-label={`Copy command: ${cmd}`}
      onClick={() => {
        void navigator.clipboard?.writeText(cmd).then(() => setDone(true))
      }}
    >
      {done ? "Copied" : "Copy command"}
    </Btn>
  )
}
