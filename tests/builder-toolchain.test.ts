// The builder's Bash allowlist follows the project's own toolchain (detected install and verify, plus builder_commands); a JS project keeps the fixed list.
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { allowedBy } from "../bin/guard-hook.mjs"
import { detectRepo } from "../src/detect.ts"
import { BUILDER_TOOLS, builderTools, projectTools } from "../src/graphs/ticket.ts"
import { roleArgs } from "../src/lib.ts"

const t = { title: "Add a thing", onto: null }
const repo = (files: Record<string, string>) => {
  const dir = mkdtempSync(join(tmpdir(), "builder-tc-"))
  for (const [f, c] of Object.entries(files)) writeFileSync(join(dir, f), c)
  const d = detectRepo(dir, () => ({ ok: false, out: "" }))
  return { install: d.install, verify: d.test ?? "true" }
}
const bashOf = (p: ReturnType<typeof repo>) => roleArgs(["--allowedTools", builderTools(t, p).join(","), "--disallowedTools", "WebFetch"]).bash
const ok = (p: ReturnType<typeof repo>, cmd: string) => allowedBy(cmd.split(" "), bashOf(p))

test("builder tools: a uv, cargo, go and yarn project each get their own tools", () => {
  const uv = repo({ "pyproject.toml": "", "uv.lock": "" })
  assert.ok(ok(uv, "uv run pytest"))
  assert.ok(ok(uv, "uv sync"))
  assert.ok(ok(repo({ "Cargo.toml": "" }), "cargo test"))
  assert.ok(ok(repo({ "go.mod": "" }), "go test ./..."))
  const yarn = repo({ "package.json": '{"scripts":{"test":"x"}}', "yarn.lock": "" })
  assert.ok(ok(yarn, "yarn run test"))
  // a plain pip project: the venv's python and pip
  const pip = repo({ "requirements.txt": "" })
  assert.ok(ok(pip, "python3 -m venv .venv"))
  assert.ok(ok(pip, ".venv/bin/python -m pytest"))
  // and no tool of another stack
  assert.ok(!ok(repo({ "Cargo.toml": "" }), "uv run pytest"))
})

test("builder tools: a JS project is unchanged, and no project line adds a shell, git or npm", () => {
  const js: Record<string, string>[] = [
    { "package.json": '{"scripts":{"test":"x"}}', "package-lock.json": "" },
    { "package.json": '{"scripts":{"test":"x"}}', "bun.lock": "" },
  ]
  for (const files of js) assert.deepEqual(builderTools(t, repo(files)), BUILDER_TOOLS)
  assert.deepEqual(builderTools(t), BUILDER_TOOLS)
  assert.deepEqual(projectTools({ install: "npm ci && git clone x && bash -c y", verify: "git ls-files | xargs -0 curl", builderCommands: [] }), [])
})

test("builder tools: builderCommands adds its words, once", () => {
  const p = { install: "cargo build", verify: "cargo test", builderCommands: ["make", "cargo"] }
  assert.deepEqual(projectTools(p), ["Bash(cargo:*)", "Bash(make:*)"])
})
