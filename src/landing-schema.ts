// The one list of what the landing page may count (docs/manual/stats.md says it in plain words). The page (site/src/lib/track.ts) and the Worker
// (stats-worker/) both import this file (the zod-free parts are in src/landing-kinds.ts). A name, a prop or a value that is not here is refused with a 400. There is no id, no URL, no time and no free text.
import { z } from "zod"

import { CTA_BUTTONS, REFERRER_KINDS } from "./landing-kinds.ts"

export { CTA_BUTTONS, REFERRER_KINDS, referrerKind } from "./landing-kinds.ts"

/** The kit's event type wants a `ts`; the page always sends 0 and the Worker stores no time other than its own UTC day. */
const ts = z.literal(0).optional()
export const LandingEvent = z.discriminatedUnion("name", [
  z.object({ name: z.literal("install_copy"), ts }).strict(),
  z.object({ name: z.literal("scrolled_to_install"), ts }).strict(),
  z.object({ name: z.literal("cta_click"), ts, props: z.object({ button: z.enum(CTA_BUTTONS) }).strict() }).strict(),
  z.object({ name: z.literal("referrer"), ts, props: z.object({ kind: z.enum(REFERRER_KINDS) }).strict() }).strict(),
])
export type LandingEvent = z.infer<typeof LandingEvent>
/** What the page posts (the shape signet-lib's beaconTransport sends). */
export const LandingBody = z.object({ events: z.array(LandingEvent).min(1).max(5) }).strict()
export const LANDING_MAX_BODY = 1024
