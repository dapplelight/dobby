// Definition of done (#1735): the settings, the feature map, the drafted done-when and the proof on a PR. Pure helpers: no model calls, no database
// (the ticket graph asks the model and stores the result). A project overrides each setting with a line in its dobby.md (see doneOverrides).
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { config, draftDirs, projectsDir, type Config } from "./config.ts"

export type Done = {
  doneWhenRequired: "off" | "draft" | "block"
  doneWhenModel: string
  tooVagueAction: "needs-you" | "start-anyway"
  proofOnPr: boolean
  proofInNotification: boolean
  featureMapToTester: number
  checkOutputMax: number
}
/** doneWhenRequired draft: a ticket with no done-when gets one drafted by doneWhenModel. Set off for no drafting. */
export const DONE_DEFAULTS: Done = {
  doneWhenRequired: "draft",
  doneWhenModel: "haiku",
  tooVagueAction: "needs-you",
  proofOnPr: true,
  proofInNotification: true,
  featureMapToTester: 20,
  checkOutputMax: 4000,
}

/** The settings for a project: its dobby.md lines, else the config, else the defaults. */
export const doneFor = (p?: { done?: Partial<Done> }, c: Partial<Pick<Config, keyof Done>> = config()): Done => ({
  ...DONE_DEFAULTS,
  ...Object.fromEntries(Object.entries(c).filter(([k, v]) => k in DONE_DEFAULTS && v !== undefined)),
  ...p?.done,
})

/** dobby.md lines: done_when_required, done_when_model, too_vague_action, proof_on_pr, proof_in_notification, feature_map_to_tester, check_output_max. A bad value is ignored. */
export function doneOverrides(m: Record<string, string | undefined>): Partial<Done> | undefined {
  const bool = (v?: string) => (v === "on" || v === "true" ? true : v === "off" || v === "false" ? false : undefined)
  const int = (v: string | undefined, lo: number, hi: number) => (/^\d+$/.test(v ?? "") && +v! >= lo && +v! <= hi ? +v! : undefined)
  const pick = <T extends string>(v: string | undefined, ok: readonly T[]) => ok.find((x) => x === v)
  const o: Partial<Done> = {
    doneWhenRequired: pick(m.done_when_required, ["off", "draft", "block"]),
    doneWhenModel: m.done_when_model?.trim() || undefined,
    tooVagueAction: pick(m.too_vague_action, ["needs-you", "start-anyway"]),
    proofOnPr: bool(m.proof_on_pr),
    proofInNotification: bool(m.proof_in_notification),
    featureMapToTester: int(m.feature_map_to_tester, 0, 100),
    checkOutputMax: int(m.check_output_max, 500, 50_000),
  }
  const set = Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined))
  return Object.keys(set).length ? set : undefined
}

// ── drafted done-when ──
/** The model's answer to "write a done-when": `DONE WHEN: ...` or `TOO VAGUE: reason`. Anything else counts as too vague (a model that does not answer must not start a build). */
export function parseDraft(text: string): { ok: true; text: string } | { ok: false; reason: string } {
  const bad = text.match(/^\s*TOO VAGUE:\s*(.*)/im)
  if (bad) return { ok: false, reason: bad[1].trim().slice(0, 300) || "the title is too vague" }
  const good = text
    .match(/^\s*DONE WHEN:\s*([\s\S]+)/im)?.[1]
    .trim()
    .slice(0, 2000)
  return good ? { ok: true, text: good } : { ok: false, reason: "the model gave no clear answer" }
}
export const draftPrompt = (title: string, rules: string) =>
  `Write a done-when line for this ticket: what must be true when it is finished, in one to three short sentences a tester can check against the running app or the tests. Do not invent features the title does not name.\nReply with exactly one of:\nDONE WHEN: <the line>\nTOO VAGUE: <one line saying what is missing>\n\nTICKET: ${title}\n\nPROJECT RULES:\n${rules.slice(0, 2000)}`

// ── feature map ──
const MAP_DIR = () => projectsDir() || fileURLToPath(new URL("../projects", import.meta.url))
export const featureMapName = (project: string) => `projects/${project}.features.md`
/** Where the map is read from: the user's projects folder first, then the repo's. "" = no map. */
export const featureMapFile = (project: string) => [...draftDirs(), MAP_DIR()].map((d) => `${d}/${project}.features.md`).find(existsSync) ?? ""
const SKIP_DIR = /^(node_modules|dist|build|out|coverage|vendor|\..*)$/
const PAGE_EXT = /\.(tsx|jsx|ts|js|vue|svelte|astro|html|mdx?)$/
/** Page routes by structure: files under a routes/ or pages/ folder (their path is the route) and app/**\/page.* (Next style). Params become :name. Sorted, no duplicates. */
export function routesOf(repo: string): string[] {
  const found = new Set<string>()
  const walk = (dir: string, depth: number, base: string | null) => {
    if (depth > 6) return
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const path = `${dir}/${e.name}`
      if (e.isDirectory()) {
        if (!SKIP_DIR.test(e.name)) walk(path, depth + 1, base ?? (/^(routes|pages)$/.test(e.name) ? path : e.name === "app" ? path : null))
        continue
      }
      if (!base || !PAGE_EXT.test(e.name) || /\.(test|spec|stories)\./.test(e.name) || /^api$/.test(path.slice(base.length + 1).split("/")[0])) continue
      const isApp = base.endsWith("/app"),
        rel = path
          .slice(base.length + 1)
          .replace(PAGE_EXT, "")
          .split(/[/.]/) // a dot in a file name is a slash too (flat routes: pr.$id.tsx)
      if (isApp ? rel[rel.length - 1] !== "page" : rel.some((s) => /^(_|__|\+|layout$)/.test(s))) continue
      const segs = rel.filter((s) => s !== "index" && !(isApp && s === "page") && !/^\(.*\)$/.test(s)).map((s) => s.replace(/^\$(.+)$/, ":$1").replace(/^\[(?:\.\.\.)?(.+)\]$/, ":$1"))
      found.add(`/${segs.join("/")}`)
    }
  }
  try {
    walk(repo, 0, null)
  } catch {
    return []
  }
  return [...found].sort()
}
const featureName = (route: string) => {
  const l = route
    .split("/")
    .filter((s) => s && !s.startsWith(":"))
    .pop()
  return l ? l[0].toUpperCase() + l.slice(1).replace(/[-_]+/g, " ") : "Home"
}
export const featureLines = (routes: string[]) => routes.map((r) => `- ${featureName(r)} | ${r} | open ${r} | the page loads and shows its main content with no errors`)
const MAP_HEAD = (project: string) =>
  `# Feature map: ${project}\n\nOne line per feature: feature | route | how to reach | expected result. Dobby gave the Tester only the lines that match the pages a change touches. Edit freely; builders add a line when a ticket changes a page.\n\n`
/** The manual command: writes the first map from the repo's routes. Never overwrites, never runs on its own. */
export function writeFeatureMap(project: string, repo: string): string {
  if (featureMapFile(project)) return `${featureMapName(project)} already exists. Nothing written.`
  const lines = featureLines(routesOf(repo))
  if (!lines.length) return `Found no pages to map in ${project}.`
  mkdirSync(MAP_DIR(), { recursive: true })
  writeFileSync(`${MAP_DIR()}/${project}.features.md`, `${MAP_HEAD(project)}${lines.join("\n")}\n`, { flag: "wx" })
  return `Wrote ${lines.length} feature${lines.length === 1 ? "" : "s"} to ${featureMapName(project)}. Check it, then commit.`
}
const isEntry = (l: string) => /^-\s.+\|.+\|/.test(l)
// ponytail: a route matches a changed file when one of its words is a path word of that file (queue <- routes/queue.tsx). A page whose file is named differently is missed; list its route words in the entry's feature name.
const words = (s: string) =>
  s
    .toLowerCase()
    .replace(PAGE_EXT, "")
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
/** The map entries that match the changed files, at most `max` lines. "" = no map, no match or max 0. */
export function featureMapFor(map: string, changed: string[], max: number): string {
  const pathWords = new Set(changed.flatMap(words))
  const hits = map
    .split("\n")
    .filter(isEntry)
    .filter((l) => {
      const route = l.split("|")[1]?.trim() ?? ""
      const w =
        route === "/"
          ? ["index", "home"]
          : route
              .split("/")
              .filter((s) => s && !s.startsWith(":"))
              .flatMap(words)
      return w.some((x) => pathWords.has(x))
    })
  return max > 0 ? hits.slice(0, max).join("\n") : ""
}
/** Files named in a diff's `diff --git` headers. */
export const changedFiles = (diff: string) => [...diff.matchAll(/^diff --git a\/(\S+) b\//gm)].map((m) => m[1])
/** The builder's `FEATURE: feature | route | how to reach | expected result` line, if it wrote one. */
export const featureLineIn = (summary: string) =>
  summary
    .match(/^\s*FEATURE:\s*(.+\|.+\|.+)$/m)?.[1]
    .trim()
    .replace(/\s+/g, " ")
    .slice(0, 400)
/** Adds the builder's line to an EXISTING map (never creates one); a line for a route already in the map replaces nothing and is skipped. */
export function addFeatureLine(project: string, summary: string): boolean {
  const file = featureMapFile(project),
    line = featureLineIn(summary)
  if (!file || !line) return false
  const text = readFileSync(file, "utf8"),
    route = line.split("|")[1]?.trim()
  if (text.split("\n").some((l) => isEntry(l) && l.split("|")[1]?.trim() === route)) return false
  writeFileSync(file, `${text.replace(/\n*$/, "\n")}- ${line}\n`)
  return true
}
export const featureBuilderLine = (project: string) =>
  featureMapFile(project)
    ? "\n\nFEATURE MAP: this ticket changes a page. End your final account with one line `FEATURE: <feature> | <route> | <how to reach it> | <expected result>` for the page or feature you added or changed, so the Tester knows what to try."
    : ""

// ── proof ──
export type Proof = { shots: { page: string; width: number; file: string }[]; flows: { name: string; passed: boolean; output?: string }[] }
/** Screenshots the Tester named in its verdict: /tmp/check-<page>-<width>.png (the page part may start with the ticket id). */
/** The Tester's flow results: one `FLOW: <name> | passed|failed | <first line of output>` line each in its verdict reason. */
export const flowsFrom = (reason: string): Proof["flows"] =>
  [...reason.matchAll(/^[ \t]*FLOW:[ \t]*([^|\n]+?)[ \t]*\|[ \t]*(passed|failed)\b[ \t]*\|?[ \t]*(.*)$/gim)].map((m) => ({
    name: m[1],
    passed: m[2].toLowerCase() === "passed",
    output: m[3].trim() || undefined,
  }))
export function proofFrom(reason: string, flows: Proof["flows"] = flowsFrom(reason)): Proof {
  const shots = [...new Set(reason.match(/\/tmp\/check-[\w-]+\.png/g) ?? [])].flatMap((f) => {
    const m = f.match(/^\/tmp\/(check-([\w-]+?)-(\d{3,4}))\.png$/)
    return m ? [{ page: m[2].replace(/^\d+-?/, "") || "page", width: +m[3], file: `${m[1]}.png` }] : []
  })
  return { shots, flows }
}
const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\s+/g, " ")
/** The PR body's Proof section: a table of screenshots (a column per width) and a line per flow. "" when there is neither (no noise on PRs that touch no pages). */
export function proofSection(p: Proof, widths: number[], imageBase = ""): string {
  const cols = [...new Set([...widths, ...p.shots.map((s) => s.width)])]
  const pages = [...new Set(p.shots.map((s) => s.page))]
  // with qaShotBase set a shot is an image served from there; else just the file name (Dobby hosts no images)
  const shot = (s?: Proof["shots"][number]) => (!s ? "" : imageBase ? `![${cell(s.page)} ${s.width}px](${imageBase.replace(/\/+$/, "")}/${s.file})` : s.file)
  const table = p.shots.length
    ? [
        `| Page | ${cols.map((w) => `${w}px`).join(" | ")} |`,
        `| --- | ${cols.map(() => "---").join(" | ")} |`,
        ...pages.map((pg) => `| ${cell(pg)} | ${cols.map((w) => shot(p.shots.find((s) => s.page === pg && s.width === w))).join(" | ")} |`),
      ].join("\n")
    : ""
  const flows = p.flows.map((f) => `${f.name}: ${f.passed ? "passed" : `failed, ${(f.output ?? "").trim().split("\n")[0] || "no output"}`}`).join("\n")
  return table || flows ? `## Proof\n\n${[table, flows].filter(Boolean).join("\n\n")}` : ""
}
/** The Proof section for the PR body from the Tester's verdict reason, with its trailing blank line; "" when there is no proof. */
export const prProof = (reason: string, widths: number[], imageBase = ""): string => {
  const s = proofSection(proofFrom(reason), widths, imageBase)
  return s && `${s}\n\n`
}
/** The merged message's one line, or "" when there is no proof. */
export function proofLine(p: Proof): string {
  const n = p.shots.length,
    total = p.flows.length,
    failed = p.flows.filter((f) => !f.passed)
  const parts = [
    n ? `${n} screenshot${n === 1 ? "" : "s"}` : "",
    total ? (failed.length ? `flows ${total - failed.length}/${total}, ${failed[0].name} failed` : `flows ${total}/${total} passed`) : "",
  ].filter(Boolean)
  return parts.length ? `Proof: ${parts.join(" · ")}` : ""
}
