// First run: help and unknown commands never touch the database, no-terminal init is one line, setup asks before jobs. Offline, temp data dir, real CLI.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"
import { askAdoptLogin, nextLine, wantJobs } from "../src/setup.ts"

const dir = mkdtempSync(`${tmpdir()}/dobby-first-`)
const env = { ...process.env, DOBBY_DIR: dir, DOBBY_SECRETS: `${dir}/s.txt`, DOBBY_CONFIG: `${dir}/config.json`, JEV_API_KEY: "" }
const run = (...a: string[]) => spawnSync(new URL("../bin/dobby", import.meta.url).pathname, a, { encoding: "utf8", env, stdio: ["ignore", "pipe", "pipe"] })
const empty = () => assert.deepEqual(readdirSync(dir), []) // no database, no data dir

test("dobby help, --help, -h and bare dobby print Getting started and never open the database", () => {
  for (const a of [["help"], ["--help"], ["-h"], []]) {
    const r = run(...a)
    assert.equal(r.status, 0)
    assert.match(r.stdout, /Getting started/)
  }
  empty()
})

test("help is plain: no founder, no owner job names, migrate is not the setup path; --all adds review", () => {
  const h = run("help").stdout,
    all = run("help", "--all").stdout
  assert.doesNotMatch(h + all, /founder|com\.dobby|owner's/)
  assert.doesNotMatch(h, /migrate/)
  assert.match(all, /move an older setup into the new config/)
  assert.match(h, /^ {2}cancel /m)
  assert.match(all, /^ {2}cancel /m)
  assert.doesNotMatch(h, /^ {2}review /m)
  assert.match(all, /^ {2}review /m)
  assert.ok(h.indexOf("Getting started") < h.indexOf("Everyday"))
  empty()
})

test("unknown command: one line, exit 1, no database", () => {
  const r = run("frobnicate")
  assert.equal(r.status, 1)
  assert.equal(r.stderr, "Unknown command: frobnicate. Run dobby help to see every command.\n")
  empty()
})

test("dobby init without a terminal and without --yes: one line on stderr, exit 1, no stack", () => {
  const r = run("init")
  assert.equal(r.status, 1)
  assert.equal(
    r.stderr,
    "No terminal to ask in. Run: dobby init --yes (takes the defaults; add --projects <folder> to pick repos and --no-jobs to skip the jobs, or dobby init --ui to answer in a browser)\n",
  )
})

test("dobby setup --dry-run prints the plan, exits 0 and writes no config", () => {
  const home = mkdtempSync(`${tmpdir()}/dobby-dry-`)
  const r = spawnSync(new URL("../bin/dobby", import.meta.url).pathname, ["setup", "--dry-run", "--projects", home], {
    encoding: "utf8",
    env: { ...env, HOME: home, DOBBY_DIR: `${home}/data`, DOBBY_SECRETS: `${home}/s.txt`, DOBBY_CONFIG: `${home}/config.json` },
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 60000,
  })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /Dobby setup \(dry run/)
  assert.match(r.stdout, /^Repos: none with a GitHub remote/m)
  assert.match(r.stdout, /^Background jobs: would be installed/m)
  assert.equal(existsSync(`${home}/config.json`), false)
  assert.equal(existsSync(`${home}/data`), false) // not even the data dir or database
})

test("dobby init <path> --yes --dry-run prints the plan and changes nothing: no project file, board, notes or channels (#2581)", () => {
  const home = mkdtempSync(`${tmpdir()}/dobby-initdry-`),
    repo = `${home}/neutral-app`
  mkdirSync(repo)
  for (const c of [
    ["init"],
    ["remote", "add", "origin", "https://github.com/acme/neutral-app.git"],
    ["config", "user.email", "a@b.c"],
    ["config", "user.name", "t"],
    ["commit", "--allow-empty", "-m", "x"],
  ])
    spawnSync("git", c, { cwd: repo })
  const r = spawnSync(new URL("../bin/dobby", import.meta.url).pathname, ["init", repo, "--yes", "--dry-run"], {
    encoding: "utf8",
    env: { ...env, HOME: home, DOBBY_DIR: `${home}/data`, DOBBY_SECRETS: `${home}/s.txt`, DOBBY_CONFIG: `${home}/config.json` },
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 60000,
  })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /dry run: nothing is written/)
  assert.match(r.stdout, /Would draft the project file projects\/neutral-app\.md/)
  assert.equal(existsSync(`${home}/data`), false) // no database, so no tickets or ideas; no channels either
  assert.equal(existsSync(`${home}/config.json`), false)
  assert.deepEqual(readdirSync(home).sort(), ["neutral-app"]) // no project file or notes anywhere under the home folder
  assert.deepEqual(readdirSync(repo), [".git"])
})

test("help says init --dry-run works with and without a project name", () => {
  assert.match(run("help", "--all").stdout, /--dry-run only prints what it would do and changes nothing, with or without a project name/)
  assert.match(run("help", "--all").stdout, /^ {2}init <project> \[--yes\] \[--dry-run\] /m)
})

test("package.json version has a CHANGELOG entry", () => {
  const v = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version
  assert.match(readFileSync(new URL("../CHANGELOG.md", import.meta.url), "utf8"), new RegExp(`^## ${v.replaceAll(".", "\\.")}$`, "m"))
})

test("setup asks before installing jobs; --yes installs without asking", async () => {
  let asked = 0
  assert.equal(
    await wantJobs(true, async () => {
      asked++
      return false
    }),
    true,
  )
  assert.equal(asked, 0)
  assert.equal(
    await wantJobs(false, async (o) => {
      asked++
      assert.equal(o.message, "Install these background jobs?")
      assert.equal(o.initialValue, true)
      return false
    }),
    false,
  )
  assert.equal(asked, 1)
})

test("init --yes keeps a github.owner that is already set; an interactive run still asks (#375)", () => {
  const have = { github: { owner: "dapplelight" } }
  assert.equal(askAdoptLogin(have, "jdoe9", true), false)
  assert.equal(askAdoptLogin(have, "jdoe9", false), true)
  assert.equal(askAdoptLogin(have, "dapplelight", false), false)
  assert.equal(askAdoptLogin({}, "jdoe9", false), false)
})

test("dobby start runs one review scan at start, not only 15 minutes later (#375)", async () => {
  const { readFileSync } = await import("node:fs")
  const src = readFileSync(new URL("../src/cli.ts", import.meta.url), "utf8")
  assert.match(src.slice(src.indexOf('case "start":')), /void reviewScan\(\)[^\n]*\n\s*console\.log\("queue loop running/)
})

test("init with --no-jobs: the Next line starts with dobby start (#406)", () => {
  assert.equal(nextLine(false), "Next: dobby start (keep it open; it builds and reviews) · dobby status · dobby doctor · dobby uninstall")
  assert.equal(nextLine(true), "Next: dobby status · dobby doctor · dobby uninstall")
})
