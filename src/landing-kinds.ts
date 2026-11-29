// The landing page's fixed lists and referrer sorting, with no imports: the site bundle (site/src/lib/track.ts) imports this file, so it must never pull in zod.
// The zod schema the Worker checks against lives in src/landing-schema.ts.
export const CTA_BUTTONS = ["github", "docs", "install", "setup_prompt"] as const
export const REFERRER_KINDS = ["search", "social", "github", "direct", "other"] as const

/** Kind of the page the visitor came from, from document.referrer. Only the kind leaves the browser, never the URL. `own` is the site's own host. */
export function referrerKind(referrer: string, own: string): (typeof REFERRER_KINDS)[number] | null {
  if (!referrer) return "direct"
  let host: string
  try {
    host = new URL(referrer).hostname.toLowerCase()
  } catch {
    return "other"
  }
  if (host === own) return null // a link inside the site (the docs back to the landing page) is not where a visitor came from
  const is = (...d: string[]) => d.some((x) => host === x || host.endsWith("." + x))
  if (is("github.com")) return "github"
  if (/(^|\.)(google|bing|duckduckgo|yahoo|baidu|yandex|ecosia|brave|kagi|startpage|qwant)\./.test(host) || is("search.brave.com")) return "search"
  if (
    is(
      "t.co",
      "x.com",
      "twitter.com",
      "reddit.com",
      "news.ycombinator.com",
      "linkedin.com",
      "lnkd.in",
      "facebook.com",
      "fb.com",
      "instagram.com",
      "youtube.com",
      "youtu.be",
      "bsky.app",
      "mastodon.social",
      "discord.com",
      "slack.com",
      "t.me",
      "telegram.org",
      "threads.net",
    )
  )
    return "social"
  return "other"
}
