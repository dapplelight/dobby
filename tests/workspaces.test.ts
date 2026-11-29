import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { areaLines, areasFromMeta, detectWorkspaces, relatedLine, relatedNote, relatedRepos, scopedVerify } from "../src/workspaces.ts"
import { draftFor } from "../src/detect.ts"
import { metaIssues } from "../src/project-keys.ts"

const put = (dir: string, f: string, text: string) => {
  mkdirSync(join(dir, f, ".."), { recursive: true })
  writeFileSync(join(dir, f), text)
}
const repo = () => mkdtempSync(join(tmpdir(), "ws-"))
const pkg = (name: string, test?: string, extra: object = {}) => JSON.stringify({ name, scripts: test ? { test } : {}, ...extra })

test("pnpm-workspace.yaml: one area per package with a pnpm filter test", () => {
  const d = repo()
  put(d, "pnpm-workspace.yaml", "packages:\n  - 'apps/*'\n  - \"libs/core\"\n  - '!apps/old'\n\ncatalog:\n  x: 1\n")
  put(d, "apps/web/package.json", pkg("@acme/web", "vitest"))
  put(d, "apps/old/package.json", pkg("old", "vitest"))
  put(d, "libs/core/package.json", pkg("core"))
  const ws = detectWorkspaces(d, "pnpm")!
  assert.deepEqual(ws.areas, [
    { name: "acme-web", path: "apps/web", test: "pnpm --filter @acme/web test" },
    { name: "core", path: "libs/core", test: null },
  ])
  assert.equal(areaLines(ws), "areas: acme-web, core\narea_acme-web: apps/web | pnpm --filter @acme/web test\n")
})

test("package.json workspaces (array and object form), npm uses -w", () => {
  for (const ws of [["packages/*"], { packages: ["packages/*"] }]) {
    const d = repo()
    put(d, "package.json", JSON.stringify({ workspaces: ws }))
    put(d, "packages/a/package.json", pkg("a", "node --test"))
    const r = detectWorkspaces(d)!
    assert.equal(r.tool, "npm")
    assert.equal(r.areas[0].test, "npm test -w packages/a")
  }
})

test("turbo.json and nx.json pick their runners", () => {
  const t = repo()
  put(t, "package.json", JSON.stringify({ workspaces: ["pkgs/*"] }))
  put(t, "turbo.json", "{}")
  put(t, "pkgs/a/package.json", pkg("a", "x"))
  assert.equal(detectWorkspaces(t, "pnpm")!.areas[0].test, "pnpm exec turbo run test --filter=a")
  const n = repo()
  put(n, "package.json", JSON.stringify({ workspaces: ["pkgs/*"] }))
  put(n, "nx.json", "{}")
  put(n, "pkgs/a/package.json", pkg("a", "x"))
  assert.equal(detectWorkspaces(n, "npm")!.areas[0].test, "npx nx run a:test")
})

test("Cargo workspace: cargo test -p per member", () => {
  const d = repo()
  put(d, "Cargo.toml", '[workspace]\nresolver = "2"\nmembers = [\n  "crates/*",\n]\n')
  put(d, "crates/core/Cargo.toml", '[package]\nname = "core-lib"\nversion = "0.1.0"\n')
  const ws = detectWorkspaces(d)!
  assert.equal(ws.tool, "cargo")
  assert.deepEqual(ws.areas, [{ name: "core-lib", path: "crates/core", test: "cargo test -p core-lib" }])
})

test("a plain repo is not a workspace", () => {
  const d = repo()
  put(d, "package.json", pkg("solo", "x"))
  assert.equal(detectWorkspaces(d), null)
  assert.equal(areaLines(null), "")
})

test("area lines round-trip through the project file and the key check", () => {
  const d = repo()
  put(d, "pnpm-workspace.yaml", "packages:\n  - 'apps/*'\n")
  put(d, "apps/web/package.json", pkg("web", "x"))
  const lines = areaLines(detectWorkspaces(d, "pnpm"))
  const meta = Object.fromEntries(
    lines
      .trim()
      .split("\n")
      .map((l) => [l.slice(0, l.indexOf(":")), l.slice(l.indexOf(":") + 1).trim()]),
  )
  assert.deepEqual(areasFromMeta(meta), [{ name: "web", path: "apps/web", test: "pnpm --filter web test" }])
  assert.deepEqual(metaIssues({ ...meta, related_repos: "api", scoped_verify: "off" }), [])
})

test("scopedVerify: one package only, else the full verify", () => {
  const p = {
    verify: "npm test",
    areaTests: [
      { name: "web", path: "apps/web", test: "web-test" },
      { name: "api", path: "apps/api", test: "api-test" },
      { name: "lib", path: "libs/x", test: null },
    ],
  }
  assert.equal(scopedVerify(p, ["apps/web/src/a.ts", "apps/web/b.ts"]), "web-test")
  assert.equal(scopedVerify(p, ["apps/web/a.ts", "apps/api/b.ts"]), "npm test")
  assert.equal(scopedVerify(p, ["apps/web/a.ts", "package.json"]), "npm test")
  assert.equal(scopedVerify(p, ["libs/x/a.ts"]), "npm test") // that package has no test of its own
  assert.equal(scopedVerify(p, ["apps/webby/a.ts"]), "npm test") // a prefix of the name is not the folder
  assert.equal(scopedVerify(p, []), "npm test")
  assert.equal(scopedVerify({ ...p, scopedVerify: false }, ["apps/web/a.ts"]), "npm test")
  assert.equal(scopedVerify({ verify: "npm test" }, ["a.ts"]), "npm test")
})

test("relatedRepos: package dep, compose path, env URL, API client config, GitHub slug; unrelated repos stay out", () => {
  const root = repo()
  const mk = (n: string) => join(root, n)
  put(mk("shop-web"), "package.json", pkg("shop-web", "x", { dependencies: { "@shop/sdk": "^1" } }))
  put(mk("shop-sdk"), "package.json", pkg("@shop/sdk", "x"))
  put(mk("shop-api"), "package.json", pkg("shop-api", "x"))
  put(mk("shop-web"), ".env.example", "API_URL=http://shop-api:8080\n")
  put(mk("billing"), "docker-compose.yml", "services:\n  app:\n    build: ../shop-api\n")
  put(mk("docs"), "orval.config.ts", "input: 'https://github.com/acme/shop-api/raw/main/openapi.yaml'")
  put(mk("notes"), "package.json", pkg("notes", "x"))
  const repos = ["shop-web", "shop-sdk", "shop-api", "billing", "docs", "notes"].map((n) => ({ name: n, dir: mk(n), remote: n === "shop-api" ? "acme/shop-api" : null }))
  const r = relatedRepos(repos)
  assert.deepEqual(r["shop-web"].sort(), ["shop-api", "shop-sdk"])
  assert.deepEqual(r.billing, ["shop-api"])
  assert.deepEqual(r.docs, ["shop-api"])
  assert.equal(r.notes, undefined)
  assert.equal(r["shop-api"], undefined)
})

test("relatedRepos: a short word like 'api' in an env var name is not a pointer", () => {
  const root = repo()
  put(join(root, "a"), ".env.example", "API_URL=https://example.com\nMY_API_KEY=\n")
  put(join(root, "api"), "package.json", pkg("api"))
  assert.deepEqual(
    relatedRepos([
      { name: "a", dir: join(root, "a") },
      { name: "api", dir: join(root, "api") },
    ]),
    {},
  )
})

test("draftFor writes areas and related_repos into the project file; relatedNote tells the builder", () => {
  const d = { dir: "/x", pm: "pnpm", install: "pnpm install", test: "pnpm test", deploy: null, base: "main", remote: null }
  const text = draftFor("web", d, "~/web", { areas: "areas: a\narea_a: p/a | t\n", related: ["api"] })
  assert.match(text, /\nareas: a\narea_a: p\/a \| t\nrelated_repos: api\n---/)
  assert.equal(relatedLine(undefined), "")
  assert.match(relatedNote({ relatedRepos: ["api", "gone"] }, { api: { repo: "/code/api" } }), /- api: \/code\/api/)
  assert.doesNotMatch(relatedNote({ relatedRepos: ["api", "gone"] }, { api: { repo: "/code/api" } }), /gone/)
  assert.equal(relatedNote({}, {}), "")
})
