// #2393: why install/test failed in setup's clean copy (five kinds), what each offers, and the first-run and doctor summary lines.
import assert from "node:assert/strict"
import { test } from "node:test"
import { failKind, failOptions } from "../src/verify-fail.ts"
import { doctorSummary } from "../src/doctor-summary.ts"
import { firstRunEnd, testTicket } from "../src/setup-steps.ts"

const kind = (step: "install" | "test", out: string) => failKind(step, out).kind

test("failKind: each of the five kinds from typical output", () => {
  assert.equal(kind("test", "connect ECONNREFUSED 127.0.0.1:5432\n1 failing"), "service")
  assert.equal(kind("test", "PrismaClientInitializationError: Can't reach database server at `localhost:5432`"), "service")
  assert.equal(kind("test", "getaddrinfo EAI_AGAIN api.example.com"), "service")
  assert.equal(kind("test", "Error: DATABASE_URL is not set"), "env")
  assert.equal(kind("test", "Invalid environment variables: { STRIPE_KEY: undefined }"), "env")
  assert.equal(failKind("test", "Error: DATABASE_URL is not set").envVar, "DATABASE_URL")
  assert.equal(kind("test", "sh: 1: vitest: not found"), "command")
  assert.equal(kind("test", "npm error Missing script: \"test\""), "command")
  assert.equal(kind("install", "spawn pnpm ENOENT"), "command")
  assert.equal(kind("install", "pnpm is not installed. Install it: corepack enable"), "command")
  assert.equal(kind("test", "running...\n(timed out after 600 s: stopped)"), "timeout")
  assert.equal(kind("install", "added 1 package\n(timed out after 600 s: stopped)"), "timeout")
  assert.equal(kind("test", "not ok 3 - adds numbers\n  expected 4, got 5\n# fail 1"), "tests")
})

test("failKind: a repo's own failing tests that mention 'timed out' or 'not found' stay real failing tests", () => {
  assert.equal(kind("test", "not ok 1 - x\n  test timed out after 1000ms"), "tests")
  assert.equal(kind("test", "not ok 1 - y\n  Error: user: not found"), "tests")
  assert.equal(kind("test", "FAIL\n  ETIMEDOUT while calling the api mock\n# fail 1"), "tests")
  assert.equal(kind("install", "npm error code ETIMEDOUT"), "timeout")
  assert.equal(kind("test", "[dotenv@17.2.0] injecting env (3) from .env\nnot ok 1 - adds\n# fail 1"), "tests")
  assert.equal(kind("test", "[dotenv@17.2.0] injecting env (3) from .env\nconnect ECONNREFUSED 127.0.0.1:5432"), "service")
  assert.equal(kind("test", "MissingEnvVarsError: .env.example lists API_KEY"), "env")
})

test("failKind: an install that fails for no known reason is a wrong command, never 'tests'; every kind has a why and a fix", () => {
  assert.equal(kind("install", "lockfile mismatch"), "command")
  for (const out of ["ECONNREFUSED", "X_KEY is required", "foo: not found", "(timed out after 1 s: stopped)", "1 failing"]) {
    const f = failKind("test", out)
    assert.ok(f.why.length > 10 && f.fixes.length >= 1, out)
  }
})

test("failOptions: the fix for the kind comes first, 'tests off' is always last, Ask Claude only when offered", () => {
  for (const k of ["service", "env", "command", "timeout", "tests"] as const) {
    const o = failOptions(k, "Ask Claude").map((x) => x.value)
    assert.equal(o.at(-1), "anyway", k)
    assert.equal(o.indexOf("anyway"), o.length - 1)
    assert.ok(o.includes("ask") && o.includes("skip"))
    assert.notEqual(o[0], "anyway")
  }
  assert.equal(failOptions("timeout")[0].value, "slow")
  assert.equal(failOptions("tests")[0].value, "retry")
  assert.equal(failOptions("env")[0].value, "set")
  assert.ok(!failOptions("env").some((x) => x.value === "ask"))
})

test("doctorSummary: ready, not ready, paused, and deploy set or not", () => {
  const ok = [{ name: "git", ok: true, required: true }]
  const base = { base: ok, rows: [{ name: "claude session", ok: true }], projects: [{ deploy: null }], paused: { builders: false, merges: true } }
  assert.equal(doctorSummary(base), "Ready to build and open PRs · merges paused · deploy not set up")
  assert.equal(doctorSummary({ ...base, projects: [{ deploy: "bun run deploy" }], paused: { builders: false, merges: false } }), "Ready to build and open PRs · merges on · deploy set up")
  assert.match(doctorSummary({ ...base, rows: [{ name: "claude session", ok: false }] }), /^Not ready to build: fix claude session · /)
  assert.match(doctorSummary({ ...base, base: [{ name: "GitHub sign-in", ok: false, required: true }] }), /^Not ready to build: fix GitHub sign-in/)
  assert.match(doctorSummary({ ...base, paused: { builders: true, merges: true } }), /^Ready, but builders are paused/)
  assert.match(doctorSummary({ ...base, projects: [] }), /^No project yet/)
  assert.equal(doctorSummary({ ...base, rows: [{ name: "old pauses", ok: false }] }).startsWith("Ready to build"), true, "a stale pause note does not make it not ready")
})

test("first run: ends with the not-merged line; the one-file test ticket is small and safe", () => {
  const end = firstRunEnd("shipped", "https://github.com/acme/app/pull/3", true)
  assert.match(end, /Draft PR: https:\/\/github.com\/acme\/app\/pull\/3/)
  assert.ok(end.endsWith("not merged, merges stay paused until you run dobby resume merges"))
  assert.doesNotMatch(firstRunEnd("failed", null, false), /resume merges/, "merges not paused: the line does not claim they are")
  const t = testTicket({ dir: "/x/app", pm: "npm", install: "true", test: "npm test", deploy: null, base: "main", remote: "acme/app" })
  assert.equal(t.project, "app")
  assert.match(t.done_when, /Exactly one new test file/)
})
