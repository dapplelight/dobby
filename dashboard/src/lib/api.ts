// Talking to the dashboard server: GETs through React Query, the live feed (/api/events), and the one write, POST /api/action.
// Types only from api-schema: the zod runtime stays out of the bundle; the server is the one that validates.
import { QueryClient, useQuery, useQueryClient, type UseQueryOptions } from "@tanstack/react-query"
import { useEffect, useSyncExternalStore } from "react"
import type { ActionReply, Snapshot } from "../../../src/api-schema.ts"

export type * from "../../../src/api-schema.ts"

/** A data read the server refused because this browser is not signed in (the page itself still loads on loopback). */
export class SignedOut extends Error {}

export const queryClient = new QueryClient({
  defaultOptions: { queries: { staleTime: 5_000, retry: (n, e) => !(e instanceof SignedOut) && n < 2, refetchOnWindowFocus: true } },
})

export async function get<T>(path: string): Promise<T> {
  const r = await fetch(path, { headers: { accept: "application/json" } })
  if (r.status === 401) throw new SignedOut("signed out")
  if (!r.ok) throw new Error((await r.text().catch(() => "")).slice(0, 300) || `The server answered ${r.status}.`)
  return r.json() as Promise<T>
}

export const useApi = <T>(path: string | null, opts: Pick<UseQueryOptions<T>, "refetchInterval" | "retry"> = {}) =>
  useQuery<T>({ queryKey: [path], queryFn: () => get<T>(path!), enabled: !!path, ...opts })

export type Session = { canAct: boolean; setup?: boolean }
export const useSession = () => useQuery<Session>({ queryKey: ["/api/session"], queryFn: () => get<Session>("/api/session"), refetchInterval: 30_000, staleTime: 25_000 })
/** Whether this browser may act, and if not, the plain reason every disabled button shows. */
export function useCanAct(): { can: boolean; why: string } {
  const s = useSession().data
  return s?.canAct ? { can: true, why: "" } : { can: false, why: "Read-only: run `dobby dashboard open` in a terminal to sign this browser in." }
}

// ── Live feed ────────────────────────────────────────────────────────────────
type Live = "connecting" | "live" | "polling"
let live: Live = "connecting"
const liveSubs = new Set<() => void>()
const setLive = (v: Live) => {
  live = v
  for (const f of liveSubs) f()
}
export const useLive = () =>
  useSyncExternalStore(
    (f) => (liveSubs.add(f), () => liveSubs.delete(f)),
    () => live,
  )

/** The home snapshot, kept fresh by the server's event stream; when the stream drops, it is polled every 15 s until it comes back. */
export function useSnapshot() {
  const qc = useQueryClient()
  const q = useQuery<Snapshot>({ queryKey: ["/api/snapshot"], queryFn: () => get<Snapshot>("/api/snapshot"), refetchInterval: () => (live === "live" ? false : 15_000) })
  useEffect(() => startFeed(qc), [qc])
  return q
}

let feedUsers = 0,
  es: EventSource | null = null
function startFeed(qc: QueryClient) {
  feedUsers++
  if (!es && typeof EventSource !== "undefined") {
    es = new EventSource("/api/events")
    es.addEventListener("open", () => setLive("live"))
    es.addEventListener("snapshot", (e) => {
      try {
        qc.setQueryData(["/api/snapshot"], JSON.parse((e as MessageEvent).data))
      } catch {}
    })
    for (const k of ["run", "review", "merge", "ticket"])
      es.addEventListener(k, () => {
        void qc.invalidateQueries({ predicate: (x) => String(x.queryKey[0]).startsWith("/api/activity") || String(x.queryKey[0]).startsWith("/api/ticket/") })
      })
    es.addEventListener("error", () => setLive("polling")) // EventSource reconnects by itself; polling covers the gap
  }
  return () => {
    if (--feedUsers === 0 && es) {
      es.close()
      es = null
      setLive("connecting")
    }
  }
}

// ── The one write ────────────────────────────────────────────────────────────
export type ActionBody = { action: string } & Record<string, unknown>
export async function postAction(body: ActionBody): Promise<ActionReply> {
  let r: Response
  try {
    r = await fetch("/api/action", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
  } catch {
    return { ok: false, message: "Could not reach the dashboard. Is it still running?" }
  }
  const reply = (await r.json().catch(() => null)) as ActionReply | null
  return reply ?? { ok: false, message: `The server answered ${r.status}.` }
}

export async function postSetup(step: string, body: Record<string, unknown> = {}): Promise<{ ok: boolean; message: string } & Record<string, unknown>> {
  try {
    const r = await fetch(`/api/setup/${step}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
    return (await r.json().catch(() => null)) ?? { ok: false, message: `The server answered ${r.status}.` }
  } catch {
    return { ok: false, message: "Could not reach setup. Is it still running?" }
  }
}
