#!/bin/sh
# Newcomer test runner (ticket #809). A fresh Claude Code agent with an EMPTY home folder gets only README.md and has to
# reach a merged PR on a test repo. Every place it gets stuck is printed on a STUCK: line, so each one can be filed and fixed.
#
#   sh scripts/newcomer-test.sh <owner/test-repo>             macOS or Linux host, throwaway HOME
#   sh scripts/newcomer-test.sh --linux <owner/test-repo>     the same inside a node:24 Docker container
#
# Needs the network and two tokens in the environment (never printed, never written to disk by this script):
#   GH_TOKEN                  GitHub token that can push and merge on the test repo
#   CLAUDE_CODE_OAUTH_TOKEN   from `claude setup-token` (the README's no-browser path)
# The test repo needs passing tests on main and one small ticket (for example "Add a --version flag").
# Dobby is not on npm yet, so the runner packs the local checkout and tells the agent to install that tarball where the
# README says `npm i -g dobby-ai`. That is the only change to the README steps, and the agent must not install background jobs.
# ponytail: the agent gets an unrestricted shell. Use a throwaway GitHub repo and tokens; --linux keeps it off your machine.
set -eu
repo="$(cd "$(dirname "$0")/.." && pwd)"

if [ "${1:-}" = "--inside" ]; then # runs in the container: /src is the checkout, /out the shared log folder
  shift; target="$1"; tgz="$(ls /out/dobby-ai-*.tgz)"
  npm i -g --silent @anthropic-ai/claude-code >/dev/null # the agent itself; not part of what is tested
  home="$(mktemp -d)"; cp /src/README.md "$home/"
else
  case "${1:-}" in --linux) linux=1; shift ;; esac
  target="${1:?usage: newcomer-test.sh [--linux] <owner/test-repo>}"
  : "${GH_TOKEN:?set GH_TOKEN}" "${CLAUDE_CODE_OAUTH_TOKEN:?set CLAUDE_CODE_OAUTH_TOKEN}"
  out="$(mktemp -d)"
  (cd "$out" && npm pack --silent "$repo" >/dev/null) # prepack builds dist/
  if [ -n "${linux:-}" ]; then
    docker run --rm -e GH_TOKEN -e CLAUDE_CODE_OAUTH_TOKEN -v "$repo:/src:ro" -v "$out:/out" node:24 \
      sh /src/scripts/newcomer-test.sh --inside "$target"
    echo "log: $out/newcomer.log"; exit 0
  fi
  tgz="$(ls "$out"/dobby-ai-*.tgz)"
  home="$(mktemp -d)"; cp "$repo/README.md" "$home/"
fi

# Empty home: nothing but README.md and a clone of the test repo where `dobby init` looks (~/projects).
export HOME="$home" npm_config_prefix="$home/.npm-global" npm_config_cache="$home/.npm-cache"
export PATH="$home/.npm-global/bin:$PATH"
unset DOBBY_DIR DOBBY_CONFIG DOBBY_CONFIG_DIR DOBBY_SECRETS
mkdir -p "$home/projects" "$home/.npm-global"
auth="$(printf 'x-access-token:%s' "$GH_TOKEN" | base64 | tr -d '\n')" # header auth: the token never lands in a URL or .git/config
git -c "http.https://github.com/.extraheader=Authorization: Basic $auth" clone --quiet "https://github.com/$target.git" "$home/projects/${target#*/}"
cd "$home"

prompt="You are a newcomer who has never seen Dobby. Your only instructions are README.md in your current folder. Do not read anything else about Dobby (no source, no other docs) except pages the README links and commands it names.
Goal: get one pull request merged on GitHub repo $target, built by Dobby from a ticket you write (a small, safe change). It is cloned in ~/projects. The sign-ins are already available as the environment variables GH_TOKEN and CLAUDE_CODE_OAUTH_TOKEN.
Two changes to the README steps, nothing else: where it says 'npm i -g dobby-ai', run 'npm i -g $tgz'; and take the no-background-jobs path (dobby init --no-jobs, then keep dobby start running in the background).
Whenever you get stuck, hit an error, a wrong or missing instruction, or must guess, print one line: STUCK: <README step> | <what happened> | <what the README should say>. Finish with RESULT: merged <PR url> or RESULT: not merged <why>."

claude -p "$prompt" --allowedTools "Bash Read Write Edit" --output-format text --max-turns 150 | tee "${out:-/out}/newcomer.log"
echo "--- places it got stuck ---"; grep '^STUCK:' "${out:-/out}/newcomer.log" || echo "none"
