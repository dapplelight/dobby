import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { skipCredentialsFile } from "../src/lib.ts"

test("usage: on macOS a credentials file with an expired or empty Claude login is skipped for the keychain, never moved; a valid one, or Linux, is used", () => {
  const dir = mkdtempSync(join(tmpdir(), "creds-")),
    file = join(dir, ".credentials.json"),
    now = Date.parse("2026-11-15T03:00:00Z")
  writeFileSync(file, JSON.stringify({ claudeAiOauth: { accessToken: "t", expiresAt: now - 1000 } }))
  assert.equal(skipCredentialsFile(file, "linux", now), false)
  assert.equal(skipCredentialsFile(file, "darwin", now, ""), true, "expired")
  assert.ok(existsSync(file), "never moved")
  writeFileSync(file, JSON.stringify({ mcpOAuth: { x: {} }, claudeAiOauth: { accessToken: "", scopes: [] } }))
  assert.equal(skipCredentialsFile(file, "darwin", now, ""), true, "only MCP logins, no Claude token (16 Nov)")
  writeFileSync(file, JSON.stringify({ claudeAiOauth: { accessToken: "t", expiresAt: now + 3600_000 } }))
  assert.equal(skipCredentialsFile(file, "darwin", now, ""), false)
  assert.equal(skipCredentialsFile(join(dir, "missing.json"), "darwin", now), false)
  writeFileSync(file, JSON.stringify({ claudeAiOauth: { accessToken: "t", expiresAt: now - 1000 } }))
  assert.equal(skipCredentialsFile(file, "darwin", now, "/Users/x/.claude-work"), false, "CLAUDE_CONFIG_DIR: the file is that install's login, never swapped for the default keychain")
  writeFileSync(file, "not json")
  assert.equal(skipCredentialsFile(file, "darwin", now, ""), true, "unreadable: the reader would stop on it too")
  writeFileSync(file, JSON.stringify({ mcpOAuth: {} }))
  assert.equal(skipCredentialsFile(file, "darwin", now, ""), true, "no Claude section at all")
})
