// A small history router: ten flat routes do not need a router library.
import { useSyncExternalStore, type AnchorHTMLAttributes, type MouseEvent } from "react"

const subs = new Set<() => void>()
const notify = () => {
  for (const f of subs) f()
}
if (typeof window !== "undefined") window.addEventListener("popstate", notify)

export function navigate(to: string, o: { replace?: boolean; keepScroll?: boolean } = {}) {
  if (to === location.pathname + location.search) return
  history[o.replace ? "replaceState" : "pushState"](null, "", to)
  notify()
  if (!o.keepScroll) window.scrollTo(0, 0)
}

const subscribe = (f: () => void) => (subs.add(f), () => subs.delete(f))
export const useLocation = () => {
  const href = useSyncExternalStore(subscribe, () => location.pathname + location.search)
  const u = new URL(href, "http://x")
  return { path: u.pathname, query: u.searchParams }
}
/** A screen link that keeps the chosen projects (?p=dobby,shop) across pages. */
export const withProject = (to: string, p = new URLSearchParams(location.search).get("p")) => (p ? `${to}?p=${p.split(",").map(encodeURIComponent).join(",")}` : to)

/** One search param as state in the URL, so a filtered view is a link. */
export function useParam(name: string, fallback = ""): [string, (v: string) => void] {
  const { query } = useLocation()
  const set = (v: string) => {
    const q = new URLSearchParams(location.search)
    if (v && v !== fallback) q.set(name, v)
    else q.delete(name)
    const s = q.toString().replace(/%2C/g, ",")
    navigate(location.pathname + (s ? `?${s}` : ""), { replace: true, keepScroll: true })
  }
  return [query.get(name) ?? fallback, set]
}

export function Link({ to, onClick, ...p }: AnchorHTMLAttributes<HTMLAnchorElement> & { to: string }) {
  return (
    <a
      href={to}
      {...p}
      onClick={(e: MouseEvent<HTMLAnchorElement>) => {
        onClick?.(e)
        if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
        e.preventDefault()
        navigate(to)
      }}
    />
  )
}
