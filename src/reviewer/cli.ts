#!/usr/bin/env node
// dobby-review [PR] [--repo owner/name] [--base branch] [--model haiku|sonnet|opus] [--config file] [--json]
// Exit 0 = pass, 1 = fail (a high or medium finding), 2 = the review could not run.
import { existsSync, readFileSync, realpathSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { reviewLocal } from "./local.ts"

const USAGE = `Usage: dobby-review [PR] [--repo owner/name] [--base branch] [--model haiku|sonnet|opus] [--config file] [--json]
Reviews pull request PR (check it out first: gh pr checkout PR) or, with no number, the current branch against its base. Posts nothing.
Settings: .dobby-review.json in the current folder, or --config. Exit 0 pass, 1 fail, 2 could not review.`

export function main(argv: string[], cwd = process.cwd()): number {
  let a: ReturnType<typeof parse>
  try {
    a = parse(argv)
  } catch (e) {
    console.error(`${(e as Error).message}\n${USAGE}`)
    return 2
  }
  if (a.values.help) {
    console.log(USAGE)
    return 0
  }
  const pr = a.positionals[0] ? Number(a.positionals[0]) : undefined
  if (a.positionals.length > 1 || (pr !== undefined && !(Number.isInteger(pr) && pr > 0))) {
    console.error(USAGE)
    return 2
  }
  const file = a.values.config ?? (existsSync(`${cwd}/.dobby-review.json`) ? `${cwd}/.dobby-review.json` : "")
  let config: unknown
  try {
    config = file ? JSON.parse(readFileSync(file, "utf8")) : undefined
  } catch {
    console.error(`Cannot read settings file ${file}`)
    return 2
  }
  const r = reviewLocal({ cwd, pr, repo: a.values.repo, base: a.values.base, model: a.values.model, config })
  console.log(a.values.json ? JSON.stringify({ verdict: r.verdict, ...r.report }) : r.markdown)
  return r.verdict === "pass" ? 0 : r.verdict === "fail" ? 1 : 2
}
const parse = (argv: string[]) =>
  parseArgs({
    args: argv,
    allowPositionals: true,
    options: { repo: { type: "string" }, base: { type: "string" }, model: { type: "string" }, config: { type: "string" }, json: { type: "boolean" }, help: { type: "boolean", short: "h" } },
  })

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) process.exitCode = main(process.argv.slice(2))
