---
title: "Install"
description: "Install Dobby on macOS or Linux, connect your repos and start the background jobs."
sidebar: { group: Start, order: 1 }
---

:::note
Dobby is in public beta.
:::

## You need

- macOS or Linux
- Node 24 or newer
- git, with `user.name` and `user.email` set
- GitHub CLI, signed in
- Claude Code on a Pro or Max plan, or an Anthropic API key

On Windows or a Linux server, start with [Install on Linux or WSL2](install-linux.md). Versions, disk space and Linux extras are in [Requirements](requirements.md).

## Install

1. Set your git name and email, sign in to GitHub, let git push with that sign-in, then sign in to Claude Code. Skip `gh auth setup-git` if `git push` already works without a password prompt. `claude` opens a session: type `/login`, finish in the browser, then `/exit`.

   ```bash title="Terminal"
   git config --global user.name "Your Name"
   git config --global user.email you@example.com
   gh auth login
   gh auth setup-git
   claude
   ```

   On a machine with no browser, run `claude setup-token` and set `CLAUDE_CODE_OAUTH_TOKEN` to the token it prints.

2. Install Dobby, then run the setup and answer its questions. Enter takes the recommended choice. `npm i -g` puts the `dobby` command on your PATH; `npx dobby-ai init` runs the setup too, but does not keep the command.

   ```bash title="Terminal"
   npm i -g dobby-ai
   dobby init
   ```

   In a script or a shell with no terminal, run `dobby init --yes` to take the recommended answers.

3. Check the install. A failed row prints its fix. If you used `--no-jobs`, the background jobs row shows them as not installed. That is expected: keep `dobby start` open instead.

   ```bash title="Terminal"
   dobby doctor
   ```

## Your repo's tests must pass

The setup runs each repo's install and test commands on main, in a clean copy. A repo whose tests fail on main is left out. At a terminal you can instead add it with tests off, or set another test command. With `--yes` it is always left out.

Dobby checks every build with those tests, so start with a repo whose tests pass on main. That matters for a first bug-fix ticket too: fix the failing test by hand first, or pick another repo. To add one more repo later, run `dobby init <repo>` (add `--yes` with no terminal).

## Turn merges on

When `dobby init` finishes on a fresh install, it pauses merges. Dobby opens pull requests but does not merge them until you run:

```bash title="Terminal"
dobby resume merges
```

If it says merges are not paused, they are already on. An install that did not finish `dobby init` never paused them.

:::tip
[Your first hour](first-hour.md) walks through the first ticket up to this step.
:::

<details>
<summary>Set up in your browser instead</summary>

```bash title="Terminal"
dobby init --ui
```

You still enter tokens and keys in the terminal.

</details>

<details>
<summary>Add repos from other folders</summary>

`dobby init` looks in ~/projects, ~/code, ~/dev, ~/src, ~/work, ~/Developer, ~/repos and ~/GitHub. For other folders:

```bash title="Terminal"
dobby init --projects ~/code,~/work
dobby init ~/code/shop
```

Repos must be on github.com, with the GitHub remote named `origin`.

</details>

<details>
<summary>npm warns "allow-scripts ... not yet covered by allowScripts"</summary>

npm 11 prints `npm warn allow-scripts ... not yet covered by allowScripts` for dobby-ai's preinstall and for better-sqlite3. Dobby still works. dobby-ai's preinstall only stops an install on native Windows (use WSL2). To run both scripts anyway:

```bash title="Terminal"
npm approve-scripts dobby-ai better-sqlite3
```

</details>

<details>
<summary>Install without admin rights</summary>

```bash title="Terminal"
curl -fsSL https://fnm.vercel.app/install | bash
fnm install 24
curl -fsSL https://claude.ai/install.sh | bash
```

Download `gh` from cli.github.com.

</details>
