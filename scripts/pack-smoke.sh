#!/bin/sh
# Release check: npm pack the package, install the tarball into an empty folder under a clean temp HOME, and run
# `dobby --help` and `dobby setup --dry-run` from the installed copy. Needs the network (npm installs the
# dependencies, better-sqlite3's prebuild among them), so it is not part of npm test; CI runs it. Usage: scripts/pack-smoke.sh
set -eu
repo="$(cd "$(dirname "$0")/.." && pwd)"
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
mkdir "$tmp/h" "$tmp/app" "$tmp/pack"
(cd "$tmp/pack" && npm pack --silent "$repo" >/dev/null) # prepack builds dist/
tgz="$(ls "$tmp"/pack/dobby-ai-*.tgz)"
export HOME="$tmp/h" npm_config_cache="$tmp/cache" DOBBY_DIR="$tmp/h/data" DOBBY_SECRETS="$tmp/h/secrets.env" DOBBY_CONFIG="$tmp/h/config.json" JEV_API_KEY=""
cd "$tmp/app"
npm init -y >/dev/null
npm install --no-audit --no-fund "$tgz" >/dev/null
dobby="$tmp/app/node_modules/.bin/dobby"
want="$(node -p "require('$repo/package.json').version")"
got="$("$dobby" --version)"
[ "$got" = "$want" ] || { echo "FAIL: dobby --version printed '$got', wanted '$want'"; exit 1; }
"$dobby" --help | grep -q "Getting started" || { echo "FAIL: dobby --help has no Getting started"; exit 1; }
echo "ok  dobby --help ($got)"
out="$("$dobby" setup --dry-run)"
echo "$out" | grep -q "dry run" || { echo "FAIL: dobby setup --dry-run did not print the dry-run plan"; exit 1; }
[ ! -e "$tmp/h/config.json" ] || { echo "FAIL: dobby setup --dry-run wrote a config"; exit 1; }
[ ! -e "$DOBBY_DIR" ] || { echo "FAIL: dobby setup --dry-run created the data dir"; exit 1; }
echo "ok  dobby setup --dry-run (wrote no config, no data dir)"
