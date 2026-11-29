// Per-project watch settings (watch after deploy, on-call) read from a project file, and the doctor row about them. No imports: lib.ts, checks.ts and watch.ts all use it.
// health_url: an address that answers 2xx/3xx when production is fine. errors: `sentry:<org>/<project>` (token SENTRY_AUTH_TOKEN in the secrets file) or a log command that prints one error per line for the last DOBBY_WATCH_MINUTES minutes.
// smoke: read-only scripts, paths inside the repo, comma separated. on_call: on|off (overrides watch.onCall). watch_look: on|off (overrides watch.look).
export type Watch = { healthUrl?: string; errors?: string; smoke: string[]; onCall?: boolean; look?: boolean }

const flag = (v?: string) => (v === "on" || v === "true" ? true : v === "off" || v === "false" ? false : undefined)

export function projectWatch(meta: Record<string, string>): Watch | undefined {
  const healthUrl = /^https?:\/\/\S+$/.test(meta.health_url?.trim() ?? "") ? meta.health_url.trim() : undefined
  const errors = meta.errors?.trim() || undefined
  // a script is a path inside the repo, run as a program (never a shell line): no absolute path, no "..", no spaces
  const smoke = (meta.smoke ?? "")
    .split(",")
    .map((x) => x.trim())
    .filter((x) => x && !x.startsWith("/") && !/(^|\/)\.\.(\/|$)/.test(x) && !/\s/.test(x))
  const onCall = flag(meta.on_call),
    look = flag(meta.watch_look)
  if (!healthUrl && !errors && !smoke.length && onCall === undefined && look === undefined) return undefined
  return { healthUrl, errors, smoke, ...(onCall === undefined ? {} : { onCall }), ...(look === undefined ? {} : { look }) }
}

/** Watch is on for a project only when it names a health URL, an error source or smoke scripts. */
export const watchOn = (p: { watch?: Watch }) => !!(p.watch && (p.watch.healthUrl || p.watch.errors || p.watch.smoke.length))

/** `dobby doctor` row for one project. Never red and never required: off just says how to turn it on. `note` = why the last watch could not run. */
export function watchCheck(name: string, p: { watch?: Watch }, note?: string) {
  const w = p.watch
  if (!watchOn(p))
    return { name: "deploy watch", ok: false, detail: `off for ${name}: no health URL, error source or smoke scripts`, fix: `add health_url: or errors: to projects/${name}.md`, required: false }
  const parts = [w!.healthUrl ? "health" : "", w!.errors ? "errors" : "", w!.smoke.length ? `${w!.smoke.length} smoke check${w!.smoke.length === 1 ? "" : "s"}` : ""].filter(Boolean)
  if (note)
    return { name: "deploy watch", ok: false, detail: `on for ${name}, but the last watch could not run: ${note}`, fix: `check health_url: and errors: in projects/${name}.md`, required: false }
  return { name: "deploy watch", ok: true, detail: `on for ${name}: ${parts.join(", ")}`, required: false }
}
