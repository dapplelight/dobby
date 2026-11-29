// Weekly rule mining (#1747, verification 5b/6). Two jobs, both off by default and per repo (review.ruleMining, review.failureRules):
//  1. Review rules: human review comments, reverts and bug tickets that repeat across PRs become rules in one PR to the repo's REVIEW.md.
//     A rule needs evidence in >= ruleMiningMinPrs PRs, a trigger that fires on the evidence diffs (diff-detectable), and survives 1-3
//     disprovers (code checks: noise, stale, already covered). At most ruleMiningMax per week. Jev picks the comments that state a rule
//     (opt-in, ruleMiningJev), the regex below is the fallback; everything else runs as code.
//  2. Failure rules: the same verify error in >= failureRuleMinTickets tickets becomes a rule in one PR to CLAUDE.md, worded by Haiku
//     (failureRuleModel). At most failureRuleMax per week.
// observe records what would be proposed in gate_events (no PR, no model call); enforce opens the PR, which then goes through normal review.
import { writeFileSync, readFileSync, existsSync } from "node:fs"
import { kvGet, kvSet, type DB } from "./db.ts"
import { gate } from "./gates.ts"
import { CHAT_MARK, MARK } from "./graphs/review.ts"
import { ask, type Q } from "./jev.ts"
import { checkText, hits, pickChecks, STOP, type Check } from "./misses.ts"
import { clip, redact } from "./notify.ts"
import type { Settings } from "./reviewer/settings.ts"
import { sameCause } from "./savings.ts"
import { addRule, scoutInjection, type Applied } from "./scout.ts"

type Run = (cmd: string, args: string[], cwd?: string) => { ok: boolean; out: string }
export type Repo = { slug: string; dir: string; base: string; project?: string }
export type Deps = {
  run: Run
  settings: (slug: string) => Settings
  /** Open a PR from a fresh worktree: `apply` edits and commits there (null = done, else why not). */
  open: (repo: Repo, o: { slug: string; title: string; body: string; apply: (wt: string) => string | null }) => Applied
  /** One Haiku call: the answer text, or null when it failed. */
  word: (project: string, prompt: string) => Promise<string | null>
  send: (text: string, key: string) => Promise<unknown>
  jev?: typeof ask
  now?: number
}

const WEEK = 7 * 86_400_000
const JEV_MAX = 20 // comments judged by Jev per run; the rest go by the regex alone
const INFRA = /usage limit|rate limit|signed out|not logged in|time(?:d)? ?out|stall|build cap|held:|network|econn|enotfound|overloaded|credit|quota|killed|cancel|paused|did not (?:start|answer)/i // not a code lesson
const oneLine = (t: string, n = 300) => clip(t.replace(/\s+/g, " ").trim(), n)

/** Once a week per repo, kind and mode: true = go (the week starts now). */
function due(db: DB, key: string, now: number) {
  if (now - Number(kvGet(db, key) ?? 0) < WEEK) return false
  kvSet(db, key, String(now))
  return true
}
const proposed = (db: DB, key: string): string[] => {
  try {
    return JSON.parse(kvGet(db, key) ?? "[]")
  } catch {
    return []
  }
}

// ---- evidence -------------------------------------------------------------------------------------------------------------------
export type Item = { pr: number; text: string; kind: "comment" | "revert" | "bug"; path?: string }

// ponytail: a keyword guess for "this comment states a lasting rule"; a missed one only means one comment is not mined
const RULEY = /\b(always|never|should(?:n'?t| not)?|must(?:n'?t| not)?|don'?t|do not|avoid|prefer|instead of|make sure|ensure|forgot|missing|needs? to|please (?:use|add|remove|keep|wrap|check))\b/i
const CHATTER = /^\s*(lgtm|thanks?|thank you|nit:?|typo|\+1)\b/i
/** The regex fallback of the rule detector (also what Jev's answer falls back to). */
export const looksLikeRule = (t: string) => t.length >= 25 && t.length <= 600 && RULEY.test(t) && !CHATTER.test(t) && !/\?\s*$/.test(t)

/** The comments that state a rule: Jev (ruleMiningJev, up to JEV_MAX per run) with the regex as its fallback, else the regex alone. */
async function stated(comments: Item[], s: Pick<Settings, "ruleMiningJev">, jev: typeof ask): Promise<Item[]> {
  const first = s.ruleMiningJev ? comments.slice(0, JEV_MAX) : []
  const said = new Map<Item, boolean>()
  if (first.length) {
    const qs: Record<string, Q> = Object.fromEntries(
      first.map((c, i) => [
        `c${i}`,
        {
          type: "choice",
          options: ["rule", "one-off"],
          fallback: looksLikeRule(c.text) ? "rule" : "one-off",
          question: `Is comment c${i} a lasting rule about how code in this repo should be written (it would apply to other changes too), not a one-off fix, a question, praise or a matter of taste?`,
        },
      ]),
    )
    const a = await jev(first.map((c, i) => `c${i}: ${redact(c.text.slice(0, 300))}`).join("\n"), qs)
    first.forEach((c, i) => said.set(c, a[`c${i}`].value === "rule"))
  }
  return comments.filter((c) => said.get(c) ?? looksLikeRule(c.text))
}

async function gather(db: DB, d: Deps, repo: Repo, s: Settings, since: string): Promise<Item[]> {
  const out: Item[] = []
  const c = d.run("gh", [
    "api",
    "-X",
    "GET",
    `repos/${repo.slug}/pulls/comments`,
    "-f",
    `since=${since}`,
    "-f",
    "per_page=100",
    "--jq",
    `[.[] | select(.user.type == "User" and .in_reply_to_id == null) | {pr: (.pull_request_url | split("/") | last | tonumber), path, body, user: .user.login}]`,
  ]) // ponytail: the newest 100 comments; paginate if a repo gets more per window
  try {
    for (const x of JSON.parse(c.ok ? c.out : "[]") as { pr: number; path?: string; body: string; user: string }[])
      if (x.user !== s.botLogin && !x.body.includes(MARK) && !x.body.includes(CHAT_MARK)) out.push({ pr: x.pr, path: x.path, text: oneLine(x.body.replace(/```[\s\S]*?```/g, " ")), kind: "comment" })
  } catch {}
  for (const h of await hits(db, { run: d.run, repos: [repo.slug], on: () => true }, since))
    if (h.repo.toLowerCase() === repo.slug.toLowerCase()) out.push({ pr: h.pr, text: checkText(h.title), kind: h.revert ? "revert" : "bug" })
  return out
}

// ---- clustering and triggers ----------------------------------------------------------------------------------------------------
const toks = (t: string) =>
  new Set(
    t
      .toLowerCase()
      .match(/[a-z][a-z0-9_]{3,}/g)
      ?.filter((w) => !STOP.has(w)) ?? [],
  )
const sim = (a: Set<string>, b: Set<string>) => {
  const n = [...a].filter((w) => b.has(w)).length
  return n ? n / (a.size + b.size - n) : 0
}
const similar = (a: string, b: string, min: number) => sim(toks(a), toks(b)) >= min

/** Greedy groups of evidence that say the same thing, the biggest first. */
export function cluster(items: Item[], min: number): Item[][] {
  const cs: { head: Set<string>; items: Item[] }[] = []
  for (const it of items) {
    const t = toks(it.text),
      c = cs.find((x) => sim(x.head, t) >= min)
    c ? c.items.push(it) : cs.push({ head: t, items: [it] })
  }
  return cs.map((c) => c.items).sort((a, b) => new Set(b.map((i) => i.pr)).size - new Set(a.map((i) => i.pr)).size)
}
/** The item closest to all the others: its text is the rule. */
const medoid = (g: Item[]) =>
  g.reduce((best, it) => {
    const score = (x: Item) => g.reduce((n, o) => n + sim(toks(x.text), toks(o.text)), 0)
    return score(it) > score(best) ? it : best
  })

const commonDir = (paths: string[]) =>
  paths
    .map((p) => p.split("/").slice(0, -1))
    .reduce((a, b) => {
      let i = 0
      while (i < a.length && i < b.length && a[i] === b[i]) i++
      return a.slice(0, i)
    })
    .join("/")
/** A trigger for a group, as a miss check has: a folder glob, else one extension, else code words (`like_this`) two PRs both use. Neither = not diff-detectable. */
function triggerOf(g: Item[], files: Map<number, string[]>): Pick<Check, "paths" | "words"> {
  const paths = [...new Set(g.flatMap((i) => (i.path ? [i.path] : (files.get(i.pr) ?? []))))]
  const dir = paths.length ? commonDir(paths) : ""
  if (dir) return { paths: [`${dir}/**`], words: [] }
  const ext = new Set(paths.map((p) => p.match(/\.\w+$/)?.[0] ?? ""))
  if (paths.length && ext.size === 1 && [...ext][0]) return { paths: [`**/*${[...ext][0]}`], words: [] }
  const seen = new Map<string, Set<number>>()
  for (const i of g) for (const m of i.text.matchAll(/`([\w.$-]{3,40})`/g)) seen.set(m[1], (seen.get(m[1]) ?? new Set()).add(i.pr))
  return {
    paths: [],
    words: [...seen]
      .filter(([, prs]) => prs.size >= 2)
      .map(([w]) => w)
      .slice(0, 5),
  }
}

// ---- diffs and disprovers -------------------------------------------------------------------------------------------------------
type Diff = { files: string[]; diff: string }
const SET = { checkTriggers: true, untriggeredChecks: "skip", maxChecksPerReview: 1 } as const
const fires = (t: Pick<Check, "paths" | "words">, x: Diff) =>
  !!(t.paths.length || t.words.length) && pickChecks([{ id: 1, text: "", source: "", fires: 0, catches: 0, ...t }], x.files, x.diff, SET).length > 0

function diffs(d: Deps, repo: Repo) {
  const cache = new Map<number, Diff>()
  return (pr: number): Diff => {
    if (!cache.has(pr)) {
      const r = d.run("gh", ["pr", "diff", String(pr), "-R", repo.slug])
      const diff = r.ok ? r.out : ""
      cache.set(pr, { diff, files: [...diff.matchAll(/^diff --git a\/.+? b\/(.+)$/gm)].map((m) => m[1]) })
    }
    return cache.get(pr)!
  }
}

type Disprove = (rule: { text: string; trigger: Pick<Check, "paths" | "words"> }) => { bad: string; note: string }
/** The disprovers, in order; ruleMiningDisprovers runs the first 1-3. Each returns why the rule fails ("" = it holds) and a note for the PR body. */
function disprovers(d: Deps, repo: Repo, s: Settings, evidence: Set<number>, diff: (pr: number) => Diff): Disprove[] {
  let clean: number[] | undefined, tree: string[] | undefined, known: string[] | undefined
  const base = `origin/${repo.base}`
  return [
    // 1. noise: the trigger fires on many recent PRs that drew no such complaint
    (r) => {
      if (!clean) {
        const l = d.run("gh", ["pr", "list", "-R", repo.slug, "--state", "merged", "--limit", String(s.ruleMiningCleanPrs + evidence.size), "--json", "number", "--jq", ".[].number"])
        clean = l.ok
          ? l.out
              .split("\n")
              .map(Number)
              .filter((n) => n && !evidence.has(n))
              .slice(0, s.ruleMiningCleanPrs)
          : []
      }
      const hit = clean.filter((n) => fires(r.trigger, diff(n))).length
      return {
        bad: clean.length && (hit * 100) / clean.length > s.ruleMiningNoisePct ? `its trigger fires on ${hit} of ${clean.length} recent PRs with no such complaint` : "",
        note: `noise: fires on ${hit} of ${clean.length} clean PRs`,
      }
    },
    // 2. stale: nothing on the base branch matches the trigger any more
    (r) => {
      tree ??= (() => {
        const t = d.run("git", ["ls-tree", "-r", "--name-only", base], repo.dir)
        return t.ok ? t.out.split("\n").filter(Boolean) : []
      })()
      const live = !tree.length || fires(r.trigger, { files: tree, diff: "" }) || r.trigger.words.some((w) => d.run("git", ["grep", "-q", "-w", "-F", w, base], repo.dir).ok) // unreadable tree = cannot tell = holds
      return { bad: live ? "" : "nothing on the base branch matches its trigger any more", note: "stale: trigger still matches the base branch" }
    },
    // 3. already covered: a similar line is in REVIEW.md, CLAUDE.md or AGENTS.md
    (r) => {
      known ??= [s.reviewFile || "REVIEW.md", "CLAUDE.md", "AGENTS.md"].flatMap((f) => {
        const o = d.run("git", ["show", `${base}:${f}`], repo.dir)
        return o.ok ? o.out.split("\n").filter((l) => /^\s*[-*]\s/.test(l)) : []
      })
      const hit = known.find((l) => similar(l, r.text, 0.5))
      return { bad: hit ? `already covered by "${oneLine(hit, 100)}"` : "", note: "covered: no similar rule in the rule files" }
    },
  ]
}

// ---- the two jobs ---------------------------------------------------------------------------------------------------------------
const bullet = (r: { text: string; why: string }) => `- ${r.text}\n  ${r.why}`

/** One PR with these rules appended under `heading` of `file`. Returns the PR link or why not. */
async function propose(d: Deps, repo: Repo, o: { slug: string; title: string; file: string; heading: string; rules: { text: string; why: string }[]; head: string; msg: string }): Promise<string> {
  const out = d.open(repo, {
    slug: o.slug,
    title: o.title,
    body: `${o.head}\n\n${o.rules.map(bullet).join("\n")}\n\nThis PR goes through the normal review like any other; nothing changes until it merges.`,
    apply: (wt) => {
      const f = `${wt}/${o.file}`
      const before = existsSync(f) ? readFileSync(f, "utf8") : `# ${o.file.replace(/\.md$/, "")}\n`
      const after = o.rules.reduce((t, r) => addRule(t, r.text, o.heading), before)
      if (after === before) return "no new rule"
      writeFileSync(f, after)
      return d.run("git", ["add", "--", o.file], wt).ok && d.run("git", ["commit", "-q", "-m", `${o.msg}\n\n${redact(o.rules.map((r) => r.text).join("\n"))}`, "--", o.file], wt).ok
        ? null
        : `couldn't commit ${o.file}`
    },
  })
  return out.pr ?? out.msg
}

/** Review rules from human comments, reverts and bug tickets. Returns log lines. */
export async function mineRules(db: DB, d: Deps, repos: Repo[]): Promise<string[]> {
  const now = d.now ?? Date.now(),
    out: string[] = []
  for (const repo of repos) {
    const s = d.settings(repo.slug)
    if (s.ruleMining === "off" || !due(db, `rulemine:review:last:${s.ruleMining}:${repo.slug}`, now)) continue
    try {
      const since = new Date(now - s.ruleMiningDays * 86_400_000).toISOString()
      const all = await gather(db, d, repo, s, since)
      const items = [
        ...(await stated(
          all.filter((i) => i.kind === "comment"),
          s,
          d.jev ?? ask,
        )),
        ...all.filter((i) => i.kind !== "comment"),
      ]
      const evidence = new Set(all.map((i) => i.pr))
      const diff = diffs(d, repo),
        run = disprovers(d, repo, s, evidence, diff)
      const have = proposed(db, `rulemine:review:done:${repo.slug}`),
        keep: { text: string; why: string }[] = []
      for (const g of cluster(items, s.ruleMiningSimilarity)) {
        if (keep.length >= s.ruleMiningMax) break
        const prs = [...new Set(g.map((i) => i.pr))]
        if (prs.length < s.ruleMiningMinPrs) continue
        const text = oneLine(medoid(g).text)
        if (have.some((h) => similar(h, text, s.ruleMiningSimilarity)) || scoutInjection(`@@\n+${text}`).length) continue // proposed before, or text that looks like an instruction to the agent
        const trigger = triggerOf(g, new Map(prs.map((n) => [n, diff(n).files])))
        if (prs.filter((n) => fires(trigger, diff(n))).length < s.ruleMiningMinPrs) continue // not diff-detectable
        const notes: string[] = []
        let bad = ""
        for (const p of run.slice(0, s.ruleMiningDisprovers)) {
          const r = p({ text, trigger })
          if (r.bad) {
            bad = r.bad
            break
          }
          notes.push(r.note)
        }
        if (bad) {
          out.push(`${repo.slug}: dropped a rule, ${bad}`)
          continue
        }
        keep.push({
          text,
          why: `Evidence: ${prs.map((n) => `#${n} (${[...new Set(g.filter((i) => i.pr === n).map((i) => i.kind))].join(", ")})`).join(", ")}. Trigger: ${[...trigger.paths, ...trigger.words].join(", ")}. Disproved by: nothing (${notes.join("; ")}).`,
        })
      }
      if (!keep.length) continue
      if (s.ruleMining === "observe") {
        gate(db, { gate: "ruleMining", mode: "observe", subject: `repo:${repo.slug}`, blocked: true, reason: `would propose ${keep.length} rule(s): ${keep.map((k) => k.text).join(" | ")}`, now })
        out.push(`${repo.slug}: ${keep.length} review rule(s) would be proposed (review.ruleMining observe)`)
        continue
      }
      const pr = await propose(d, repo, {
        slug: "review-rules",
        title: `Review rules learned from review comments, reverts and bugs (${keep.length})`,
        file: s.reviewFile || "REVIEW.md",
        heading: "Learned from reviews",
        rules: keep,
        head: `Dobby mined ${keep.length} rule(s) that repeat across at least ${s.ruleMiningMinPrs} PRs in the last ${s.ruleMiningDays} days (review.ruleMining). Each was checked against ${s.ruleMiningDisprovers} disprover(s) and has a trigger that fires on its evidence diffs.`,
        msg: "Review rules mined from repeated review feedback",
      })
      if (pr.startsWith("https://")) {
        kvSet(db, `rulemine:review:done:${repo.slug}`, JSON.stringify([...keep.map((k) => k.text), ...have].slice(0, 200)))
        await d.send(
          `📏 Review rules proposed · ${repo.slug}\n\n${keep.length} rule(s) for ${s.reviewFile || "REVIEW.md"}, in a pull request that goes through normal review:\n${pr}`,
          `rulemine:review:${repo.slug}:${new Date(now).toISOString().slice(0, 10)}`,
        )
        out.push(`${repo.slug}: ${keep.length} review rule(s) proposed ${pr}`)
      } else out.push(`${repo.slug}: review rules not proposed: ${pr}`)
    } catch (e) {
      out.push(`${repo.slug}: rule mining failed: ${(e as Error).message}`)
    }
  }
  return out
}

/** Failure rules: the same verify error in several tickets of a project. Returns log lines. */
export async function failureRules(db: DB, d: Deps, repos: Repo[]): Promise<string[]> {
  const now = d.now ?? Date.now(),
    out: string[] = []
  for (const repo of repos) {
    const s = d.settings(repo.slug)
    if (!repo.project || s.failureRules === "off" || !due(db, `rulemine:failure:last:${s.failureRules}:${repo.slug}`, now)) continue
    try {
      const since = new Date(now - s.failureRuleDays * 86_400_000).toISOString()
      const rows = (
        db
          .prepare("SELECT s.ticket, s.reason FROM steps s JOIN tickets t ON t.id=s.ticket WHERE s.kind='verify' AND s.ok=0 AND t.project=? AND s.at>=? AND s.reason IS NOT NULL ORDER BY s.id DESC")
          .all(repo.project, since) as { ticket: number; reason: string }[]
      ).filter((r) => r.reason.length >= 12 && !INFRA.test(r.reason))
      const groups: { reason: string; tickets: Set<number> }[] = []
      for (const r of rows) {
        const g = groups.find((x) => sameCause(x.reason, r.reason))
        g ? g.tickets.add(r.ticket) : groups.push({ reason: r.reason, tickets: new Set([r.ticket]) })
      }
      const have = proposed(db, `rulemine:failure:done:${repo.slug}`),
        keep: { text: string; why: string }[] = []
      for (const g of groups.filter((x) => x.tickets.size >= s.failureRuleMinTickets).sort((a, b) => b.tickets.size - a.tickets.size)) {
        if (keep.length >= s.failureRuleMax) break
        if (have.some((h) => sameCause(h, g.reason))) continue
        // observe never calls the model: the plain wording stands in and the PR is not opened
        const plain = `Avoid this verify failure, seen in ${g.tickets.size} tickets: ${oneLine(g.reason, 180)}`
        const worded =
          s.failureRules === "enforce" && s.failureRuleModel === "haiku"
            ? oneLine(
                (
                  await d.word(
                    repo.project,
                    `Write ONE line for the CLAUDE.md of a code repo that tells coding agents how to avoid this error. Start with a verb, at most 200 characters, no quotes, links or code fences. The error showed up in ${g.tickets.size} tickets:\n${oneLine(g.reason, 400)}`,
                  )
                )?.split("\n")[0] ?? "",
                250,
              )
            : ""
        const text = worded.length >= 15 && !scoutInjection(`@@\n+${worded}`).length ? worded : plain
        keep.push({
          text,
          why: `Seen in tickets ${[...g.tickets]
            .sort((a, b) => a - b)
            .map((t) => `#${t}`)
            .join(", ")}. Error: ${oneLine(g.reason, 160)}`,
        })
        have.push(g.reason)
      }
      if (!keep.length) continue
      if (s.failureRules === "observe") {
        gate(db, { gate: "failureRules", mode: "observe", subject: `repo:${repo.slug}`, blocked: true, reason: `would propose ${keep.length} rule(s): ${keep.map((k) => k.text).join(" | ")}`, now })
        out.push(`${repo.slug}: ${keep.length} failure rule(s) would be proposed (review.failureRules observe)`)
        continue
      }
      const pr = await propose(d, repo, {
        slug: "failure-rules",
        title: `CLAUDE.md rules from repeated verify failures (${keep.length})`,
        file: "CLAUDE.md",
        heading: "Learned from failures",
        rules: keep,
        head: `The same verify error showed up in at least ${s.failureRuleMinTickets} tickets in the last ${s.failureRuleDays} days (review.failureRules). Each rule is worded by ${s.failureRuleModel === "haiku" ? "Haiku" : "the error text itself"}.`,
        msg: "CLAUDE.md rules from repeated verify failures",
      })
      if (pr.startsWith("https://")) {
        kvSet(db, `rulemine:failure:done:${repo.slug}`, JSON.stringify(have.slice(-200)))
        await d.send(
          `📏 CLAUDE.md rules proposed · ${repo.slug}\n\n${keep.length} rule(s) from errors that kept coming back, in a pull request that goes through normal review:\n${pr}`,
          `rulemine:failure:${repo.slug}:${new Date(now).toISOString().slice(0, 10)}`,
        )
        out.push(`${repo.slug}: ${keep.length} failure rule(s) proposed ${pr}`)
      } else out.push(`${repo.slug}: failure rules not proposed: ${pr}`)
    } catch (e) {
      out.push(`${repo.slug}: failure rules failed: ${(e as Error).message}`)
    }
  }
  return out
}
