#!/bin/sh
# Fresh-machine install test (ticket #2026). Run it as a SECOND macOS user, or in a macOS VM, never as the owner:
#   sh scripts/fresh-install-test.sh <dobby-ai-0.1.0-beta.3.tgz> <owner/throwaway-repo>
# It installs the tarball, runs `dobby setup` on the throwaway repo, builds one tiny ticket to a PR, and opens the dashboard.
# Every step that fails and has to be fixed by hand is written to findings.md. Page: docs/manual/fresh-install-test.md
#
# Safety: refuses to run when this account already has Dobby data or any com.dobby.* job. Never installs background jobs
# (always --no-jobs, never `dobby jobs install`). The dashboard and telemetry use ports 4793 and 4794, never 4710 or 4711.
# The PR is left open and merges stay paused. ponytail: the repo's tests are not run by this script; setup does that.
set -u
tgz="${1:?usage: fresh-install-test.sh <dobby-ai-*.tgz> <owner/throwaway-repo>}"; target="${2:?usage: fresh-install-test.sh <dobby-ai-*.tgz> <owner/throwaway-repo>}"
tgz="$(cd "$(dirname "$tgz")" && pwd)/$(basename "$tgz")"
name="${target#*/}"; port=4793; otel=4794
work="${DOBBY_FRESH_WORK:-$HOME/dobby-fresh-test}"; findings="$work/findings.md"; log="$work/log"
die() { echo "REFUSED: $*" >&2; exit 2; }

# --- guards: this must be a fresh account
[ "$(uname)" = Darwin ] || die "macOS only (Linux: docs/manual/install-linux.md)"
[ -f "$tgz" ] || die "no such tarball: $tgz"
case "$(basename "$tgz")" in dobby-ai-0.1.0-beta.3.tgz) ;; *) die "expected dobby-ai-0.1.0-beta.3.tgz" ;; esac
case "$target" in */*) ;; *) die "second argument is owner/repo" ;; esac
[ ! -e "$HOME/.local/share/dobby" ] && [ ! -e "$HOME/.config/dobby" ] || die "$HOME already has Dobby data. Use a fresh macOS user or a VM, not the owner's account"
ls "$HOME"/Library/LaunchAgents/com.dobby.* >/dev/null 2>&1 && die "$HOME has com.dobby.* jobs"
launchctl list 2>/dev/null | grep -q 'com\.dobby\.' && die "com.dobby.* jobs are loaded for this user"
for q in $port $otel; do nc -z 127.0.0.1 $q 2>/dev/null && die "port $q is in use"; done
unset DOBBY_DIR DOBBY_CONFIG DOBBY_CONFIG_DIR DOBBY_SECRETS
mkdir -p "$work/npm-global" && : > "$log" && printf '# Findings\n\nSteps that failed or needed a manual fix.\n\n' > "$findings"
export npm_config_prefix="$work/npm-global" npm_config_cache="$work/npm-cache" DOBBY_OTEL_PORT=$otel
export PATH="$work/npm-global/bin:$PATH"

# step <name> <command...>: run it; on failure record a finding and, at a terminal, let the operator fix it by hand and retry
step() {
  s="$1"; shift; echo "== $s"
  while :; do
    "$@" >>"$log" 2>&1 && { echo "ok  $s"; return 0; }
    echo "FAIL $s: $(tail -n 3 "$log" | tr '\n' ' ')"
    printf -- '- **%s**: `%s` failed. Last output: `%s`\n' "$s" "$*" "$(tail -n 3 "$log" | tr '\n' ' ' | cut -c1-300)" >> "$findings"
    [ -t 0 ] || { echo "no terminal: stopping. See $findings"; exit 1; }
    printf 'Fix it by hand, then Enter to retry, or s + Enter to skip: '; read -r a
    if [ "$a" = s ]; then echo "  (skipped: manual fix needed)" >> "$findings"; return 1; fi
    echo "  (fixed by hand, then it passed on retry: this step needs a doc or code fix)" >> "$findings"
  done
}

prereq() { command -v node >/dev/null && [ "$(node -p 'process.versions.node.split(".")[0]')" -ge 24 ] && command -v git >/dev/null && git config user.name >/dev/null && git config user.email >/dev/null && gh auth status && command -v claude; }
version() { [ "$(dobby --version)" = "0.1.0-beta.3" ]; }
repo() {
  mkdir -p "$HOME/projects" && [ -d "$HOME/projects/$name/.git" ] || gh repo clone "$target" "$HOME/projects/$name" || return 1
  cd "$HOME/projects/$name" || return 1
  git rev-parse HEAD >/dev/null 2>&1 && return 0 # already has commits: use it as is
  printf '{ "name": "%s", "private": true, "type": "module", "scripts": { "test": "node --test" } }\n' "$name" > package.json
  printf 'export const add = (a, b) => a + b\n' > index.js
  printf 'import { test } from "node:test"\nimport assert from "node:assert"\nimport { add } from "./index.js"\ntest("add", () => assert.equal(add(1, 2), 3))\n' > index.test.js
  printf '# %s\n' "$name" > README.md; printf 'node_modules\n' > .gitignore
  git add -A && git commit -qm "Seed throwaway repo" && git branch -M main && git push -q -u origin main
}
ticket() {
  out="$(dobby add "$name" "Add a --version flag" "node index.js --version prints the version from package.json" --no-issue)" || return 1
  echo "$out"; id="$(echo "$out" | sed -n 's/^#\([0-9]*\) .*/\1/p' | head -n 1)"; [ -n "$id" ] || return 1
  dobby run "$id"
}
pr() { [ -n "$(gh pr list -R "$target" --state all --json url -q '.[].url')" ]; }
dashboard() {
  dobby dashboard --port $port >>"$log" 2>&1 & echo $! > "$work/dashboard.pid"; sleep 4
  tok="$(sed -n 's/^DASHBOARD_TOKEN=//p' "$HOME/.config/dobby/secrets.env")"; [ -n "$tok" ] || return 1 # never printed
  [ "$(curl -s -o /dev/null -w '%{http_code}' -c "$work/jar" "http://127.0.0.1:$port/auth?token=$tok")" = 302 ] || return 1
  curl -s -b "$work/jar" "http://127.0.0.1:$port/" | grep -qi '<div id="root"\|<html'
}

step "prerequisites (node 24, git name and email, gh and claude signed in)" prereq
step "install the beta.3 tarball" npm i -g --no-audit --no-fund "$tgz"
step "dobby --version is 0.1.0-beta.3" version
step "throwaway repo cloned (and seeded if empty)" repo
step "dobby setup --yes --no-jobs" dobby setup --yes --no-jobs --projects "$HOME/projects"
step "dobby doctor" dobby doctor
step "one tiny ticket to a PR (dobby run, can take 10 to 40 minutes)" ticket
step "a pull request exists on $target" pr
step "dashboard opens on port $port" dashboard
[ -f "$work/dashboard.pid" ] && kill "$(cat "$work/dashboard.pid")" 2>/dev/null
echo "--- findings ($findings) ---"; sed -n '4,$p' "$findings" | grep . || echo "none: no step needed a manual fix"
