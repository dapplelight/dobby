// The landing page's counts: a handful of fixed events (src/landing-kinds.ts, src/landing-schema.ts) sent with the beacon transport of Signet's web analytics kit.
// No cookie, no localStorage, no id (so not the kit's createAnalytics, which keeps an anonymous id and a session in localStorage), no URL: only the event,
// the button from a fixed list, and the kind of referrer. Nothing leaves before the page's load event, with Do Not Track or Global Privacy Control on,
// PUBLIC_LANDING_STATS_URL overrides the collector (default: the owner's, same as src/stats.ts); set it to "" at build time to send nothing.
import { beaconTransport } from "@dapplelight/signet-lib/analytics"
import { referrerKind } from "../../../src/landing-kinds.ts"
import type { LandingEvent } from "../../../src/landing-schema.ts"

const url: string | undefined = import.meta.env.PUBLIC_LANDING_STATS_URL ?? "https://dobby-stats.nimitharia1.workers.dev/v1/landing"
type Out = Omit<LandingEvent, "ts">
let queue: Out[] = []
let ready = typeof document !== "undefined" && document.readyState === "complete"
let first = true

const off = () =>
  !url ||
  (navigator as { doNotTrack?: string }).doNotTrack === "1" ||
  (window as { doNotTrack?: string }).doNotTrack === "1" ||
  (navigator as { globalPrivacyControl?: boolean }).globalPrivacyControl === true

function flush() {
  const events = queue
  queue = []
  if (!events.length || off()) return
  if (first) {
    // the referrer kind rides with the first event, once
    first = false
    const kind = referrerKind(document.referrer, location.hostname)
    if (kind) events.unshift({ name: "referrer", props: { kind } })
  }
  try {
    beaconTransport(url!)(events.map((e) => ({ ...e, ts: 0 }) as never))
  } catch {}
}

export function track(e: Out) {
  if (typeof window === "undefined") return
  queue.push(e)
  if (ready) flush()
}

if (typeof window !== "undefined" && !ready)
  addEventListener(
    "load",
    () => {
      ready = true
      flush()
    },
    { once: true },
  )
