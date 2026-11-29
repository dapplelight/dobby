// Plain words for numbers and times.
export const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en")} ${n === 1 ? one : many}`
export const usd = (n: number | null | undefined) =>
  n == null ? "–" : n >= 100 ? `$${Math.round(n).toLocaleString("en")}` : n >= 1 ? `$${n.toFixed(2)}` : n > 0 ? (n < 0.005 ? "<1¢" : `${Math.round(n * 100)}¢`) : "$0"
/** A part of a whole as a percent, from the counts (never a pre-made ratio): share(72, 72) -> "100%"; no whole -> "–". */
export const share = (part: number, whole: number) => (whole > 0 ? new Intl.NumberFormat("en", { style: "percent", maximumFractionDigits: 0 }).format(part / whole) : "–")
export const pct = (n: number | null | undefined, d = 0) => (n == null ? "–" : `${Number(n.toFixed(d))}%`)

export function duration(ms: number | null | undefined): string {
  if (ms == null) return "–"
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s}s`
  const m = Math.round(s / 60)
  if (m < 60) return `${m} min`
  const h = Math.floor(m / 60),
    r = m % 60
  if (h < 48) return r ? `${h} h ${r} min` : `${h} h`
  return `${Math.round(h / 24)} days`
}

/** "5 min ago", "3 h ago", "2 days ago" from a time; "35m" style strings from the server pass through as words. */
export function ago(t: number | string | null | undefined, now = Date.now()): string {
  if (t == null || t === "") return ""
  const ms = typeof t === "number" ? t : Date.parse(t)
  if (Number.isNaN(ms)) return ""
  const m = Math.max(0, Math.round((now - ms) / 60_000))
  if (m < 1) return "just now"
  if (m < 60) return `${m} min ago`
  if (m < 48 * 60) return `${Math.round(m / 60)} h ago`
  return `${Math.round(m / 1440)} days ago`
}
/** What the plan panels say when there is no fresh reading (never a guess), when the last real one was, and which reader the numbers came from. */
export const planUnknown = (lastAt: number | null | undefined, now = Date.now()) => (lastAt ? `Plan usage unknown, last reading ${ago(lastAt, now)}.` : "Plan usage unknown: no reading yet.")
export const planSource = (r: { source: string; at: number }, now = Date.now()) => `Read from ${r.source === "account" ? "your Claude account" : "the Claude Code plugin"} ${ago(r.at, now)}`
export const modelWeek = (name: string) => `${name.charAt(0).toUpperCase()}${name.slice(1)} this week`
/** The server's compact age ("35m", "2h", "3d") as words. */
export const age = (s: string | null | undefined) => {
  const m = s?.match(/^(\d+)([mhd])$/)
  if (!m) return s ?? ""
  const n = Number(m[1])
  return m[2] === "m" ? (n < 1 ? "just now" : `${n} min`) : m[2] === "h" ? `${n} h` : plural(n, "day")
}
export const ageDays = (s: string | null | undefined) => {
  const m = s?.match(/^(\d+)([mhd])$/)
  return !m ? 0 : m[2] === "d" ? Number(m[1]) : m[2] === "h" ? Number(m[1]) / 24 : 0
}

export function until(t: number | null | undefined, now = Date.now()): string {
  if (!t) return ""
  const m = Math.round((t - now) / 60_000)
  if (m <= 0) return "now"
  if (m < 60) return `in ${m} min`
  if (m < 36 * 60) return `in ${Math.round(m / 60)} h`
  return `on ${new Date(t).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" })}`
}
export const clock = (t: number | string) => new Date(t).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })
export const dayName = (t: number | string) => {
  const d = new Date(t),
    today = new Date()
  const y = new Date()
  y.setDate(today.getDate() - 1)
  if (d.toDateString() === today.toDateString()) return "Today"
  if (d.toDateString() === y.toDateString()) return "Yesterday"
  return d.toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "short" })
}
export const shortDate = (t: number | string) => new Date(t).toLocaleDateString("en-GB", { day: "numeric", month: "short" })

/** A ticket status in the owner's words. */
export const STATUS: Record<string, string> = {
  backlog: "In the backlog",
  ready: "Queued",
  running: "Building",
  fixing: "Fixing review findings",
  approval: "Waiting for your OK",
  shipped: "Shipped",
  failed: "Stuck",
  declined: "Declined",
  split: "Split into smaller tickets",
  waiting: "Waiting on setup",
}
export const statusWord = (s: string) => STATUS[s] ?? s.charAt(0).toUpperCase() + s.slice(1)
/** Role and step names from the data, in plain words. */
const STEP: Record<string, string> = {
  build: "Build",
  check: "Tester",
  review: "Review",
  verify: "Tests",
  design: "Design",
  explain: "Write-up",
  merge: "Merge",
  resolve: "Conflict fix",
  queued: "Waiting in the queue",
  deploy: "Deploy",
  onboard: "Onboarding",
  plan: "Planning",
}
export const stepWord = (s: string) => STEP[s] ?? s.replace(/^\w/, (c) => c.toUpperCase())
/** A note or status as one plain sentence: no "needs you:", no build counts, no BLOCKED:, no markdown or links. */
const ERRNO: Record<string, string> = {
  EPERM: "Permission denied",
  EACCES: "Permission denied",
  ENOENT: "File not found",
  ENOSPC: "Disk full",
  ETIMEDOUT: "Timed out",
  ECONNREFUSED: "Connection refused",
  ECONNRESET: "Connection dropped",
  EADDRINUSE: "Port already in use",
  EEXIST: "File already exists",
  EBUSY: "File is busy",
}
/** Home folders, worktrees and temp paths shortened: "/Users/a/projects/x/.claude/worktrees/abc/src/y.ts" -> "src/y.ts", "/Users/a/x" -> "~/x". */
export const shortPaths = (s: string) =>
  s
    .replace(/\/(?:Users|home)\/[^/\s'"]+\/[^\s'"]*?\/\.claude\/worktrees\/[^/\s'"]+\//g, "")
    .replace(/\/(?:Users|home)\/[^/\s'"]+\//g, "~/")
    .replace(/\/(?:private\/)?(?:tmp|var\/folders)\/[^\s'"]*/g, "a temp file")
/** "error Error: EPERM: operation not permitted, unlink '/Users/a/x/y'" -> "Permission denied (EPERM) on ~/x/y". */
export const plainError = (s: string) =>
  shortPaths(s).replace(/(?:\berror\s+)?(?:\bError:\s*)?\b(E[A-Z]{3,})\b:?\s*([^,'"\n]*)(?:,\s*\w+\s+'([^']+)')?/, (m, code: string, _msg: string, path?: string) =>
    ERRNO[code] ? `${ERRNO[code]} (${code})${path ? ` on ${path}` : ""}` : m,
  )

export function cleanNote(s: string | null | undefined, max = 160): string {
  if (!s) return ""
  let t = plainError(s)
    .replace(/\*\*|`|__/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/\s+/g, " ")
    .trim()
  t = t
    .replace(/^needs you:\s*/i, "")
    .replace(/^\d+ builds? did not get it through (QA|testing):\s*/i, "")
    .replace(/^BLOCKED:\s*/i, "")
  t = t.replace(/^(prepare|preflight|crashed): /i, (m) => m[0].toUpperCase() + m.slice(1))
  const first = t.match(/^.*?[.!?](?=\s|$)/)?.[0] ?? t
  const out = first.length <= max ? first : `${first.slice(0, max).replace(/\s+\S*$/, "")}…`
  return out.charAt(0).toUpperCase() + out.slice(1)
}
/** "foreman/139" style text out of a one-line status; markdown marks out. */
export const plain = (s: string) =>
  s
    .replace(/\*\*|`/g, "")
    .replace(/^\s*(needs you:\s*)/i, "")
    .replace(/^BLOCKED:\s*/i, "")
    .trim()

/** A goal's short name: its first sentence or clause, for one-line rows. The full text stays in the detail. */
export function goalName(text: string): string {
  const t = text.replace(/\s+/g, " ").trim()
  const cut = t.search(/[.!?](\s|$)|\s[–—-]\s|:\s|;\s/)
  const head = (cut >= 8 ? t.slice(0, cut) : t).replace(/\s*\([^)]*$/, "") // drop a bracket the cut left open
  return head.length > 90 ? `${head.slice(0, 88).replace(/\s+\S*$/, "")}…` : head
}

/** An Activity result word as a state: merged, passed, waiting on another round, or broken. Shown with an icon and the word itself. */
export function resultState(result: string, problem: boolean): "pass" | "fail" | "wait" | "merged" {
  if (result.startsWith("Merged")) return "merged"
  if (/^(Retried|Could not run|Needed changes|Skipped|Declined)/.test(result)) return "wait"
  if (problem || /^(Failed|Needs you)/.test(result)) return "fail"
  return "pass"
}
/** Paths and snake_case names as inline code, so markdown never reads their underscores as bold or italics. Code spans and fences stay as they are. */
export const codePaths = (md: string) =>
  md
    .split(/(```[\s\S]*?```|`[^`\n]*`)/)
    .map((part, i) =>
      i % 2
        ? part
        : part.replace(/(?<![\w`/:.~-])((?:~|\.{1,2})?\/?(?:[\w.@-]+\/)+[\w.@-]*[\w@-]|[A-Za-z0-9.-]*_[\w.-]*[A-Za-z0-9])(?![\w`/])/g, (m) =>
            (m.includes("/") ? /^[~./]|\/.*\/|\/[^/]*\.\w+$/.test(m) : true) && !/^[\d.]+$/.test(m) ? `\`${m}\`` : m,
          ),
    )
    .join("")
