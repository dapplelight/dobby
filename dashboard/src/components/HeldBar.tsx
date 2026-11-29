// Merge, deploy, decline, retry and dismissals wait 8 s on the server. This bar counts them down with Undo, then shows how each came out.
import { X } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import type { Snapshot } from "../lib/api.ts"
import { Link } from "../lib/router.tsx"
import { useSnapshot } from "../lib/api.ts"
import { ActBtn, Btn, useAct } from "./ui.tsx"

type Held = Snapshot["held"][number]

const VERB: Record<string, [string, string]> = {
  merge: ["Merging", "Merged"],
  deploy: ["Deploying", "Deployed"],
  decline: ["Declining", "Declined"],
  retry: ["Retrying", "Retry started for"],
  dismissIdea: ["Dropping idea", "Dropped idea"],
  dismissFinding: ["Dismissing finding", "Dismissed finding"],
}

export function HeldBar() {
  const live = useSnapshot().data?.held ?? []
  const { undo } = useAct()
  const [, tick] = useState(0)
  // The server drops a finished action after a few seconds; a failure stays here until the owner closes it.
  const failed = useRef(new Map<string, Held>())
  const [closed, setClosed] = useState<string[]>([])
  for (const h of live) if (h.state === "failed") failed.current.set(h.actionId, h)
  const held = [...live.filter((h) => h.state !== "failed"), ...failed.current.values()].filter((h) => !closed.includes(h.actionId))
  useEffect(() => {
    if (!held.length) return
    const t = setInterval(() => tick((n) => n + 1), 500)
    return () => clearInterval(t)
  }, [held.length])
  if (!held.length) return null
  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-4 z-40 flex flex-col items-center gap-2 px-4" aria-live="polite">
      {held.map((h) => {
        const [doing, done] = VERB[h.action] ?? [h.action, h.action]
        const name = h.title || h.ref
        const secs = Math.max(0, Math.ceil((h.runsAt - Date.now()) / 1000))
        return (
          <div key={h.actionId} className="overlay pointer-events-auto flex w-full max-w-xl items-center gap-4 px-4 py-3">
            <p className="min-w-0 flex-1 text-[0.9375rem]">
              {h.state === "held" ? (
                <>
                  <span className="font-medium">{doing}</span> <span className="clamp-1 inline">{name}</span> <span className="mono text-text-muted">in {secs}s</span>
                </>
              ) : h.state === "running" ? (
                <>
                  <span className="font-medium">{doing}</span> {name}…
                </>
              ) : h.state === "ran" ? (
                <>
                  <span className="font-medium">{done}</span> {name}. <span className="text-text-secondary">{h.message}</span>
                </>
              ) : (
                <>
                  <span className="broken font-medium">
                    {doing} {name} did not work.
                  </span>{" "}
                  <span className="text-text-secondary">{h.message || "No reason came back."}</span>
                </>
              )}
            </p>
            {h.state === "held" ? (
              <ActBtn size="sm" kind="primary" keyHint="U" onClick={() => void undo(h.actionId)}>
                Undo
              </ActBtn>
            ) : null}
            {h.state === "failed" ? (
              <>
                {h.id ? (
                  <Link to={`/t/${h.id}`} className="btn btn-sm" onClick={() => setClosed((c) => [...c, h.actionId])}>
                    Open ticket
                  </Link>
                ) : null}
                <Btn size="sm" kind="ghost" className="btn-icon" aria-label="Close" onClick={() => setClosed((c) => [...c, h.actionId])}>
                  <X className="size-4" aria-hidden />
                </Btn>
              </>
            ) : null}
          </div>
        )
      })}
    </div>
  )
}
