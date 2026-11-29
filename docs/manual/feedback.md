---
title: "Report a bug or share an idea"
description: "Tell Dobby what broke or what you want. It writes a scrubbed GitHub issue, shows you all of it, and posts only when you say yes."
sidebar: { group: Guides, order: 22 }
---

You can report a bug or share an idea without leaving your terminal or your agent. Dobby writes the issue for you, removes anything private, shows you the whole text, and posts it only after you say yes.

## Report something

```
dobby feedback "the tick job stops after the first ticket" --bug
dobby feedback "let me pause one project from the dashboard"
```

Without `--bug`, your words are an idea. Run `dobby feedback` with no words to see the usage line.

If you use Dobby through an agent such as Claude Code, just say it: "report a bug", "this is broken, tell Dobby", or "here is some feedback". The agent calls the `feedback` op of `dobby_ticket` with your words. Dobby asks you before anything posts, the same way it asks before a merge. If your client cannot ask, the draft goes to your inbox with a Post button and nothing happens until you tap it.

## What the draft holds

- Your words, as the body.
- The Dobby version, your operating system and your Node version.
- For a bug: the `dobby doctor` summary line and the last error Dobby logged.

Before it is shown, Dobby scrubs the draft. Your home folder becomes `~`, email addresses become `<email>`, tokens and keys become `<token>`, and your project and repo names become `<repo>`. You never see the raw values in the draft, and they are never posted.

The draft is built on your machine with no AI call. Nothing is sent to Jev or to any model.

## You say yes first

Dobby prints the draft exactly as it would be posted, then asks:

```
Post this to dapplelight/dobby? [y/N]
```

Anything other than `y` prints `Nothing sent.` With no terminal (a script or a pipe), Dobby prints the draft and sends nothing unless you add `--yes`.

Before posting, Dobby searches the repo's open issues for a similar title. If it finds one, it asks whether to add a +1 comment there instead of opening a new issue. Answer no to open a new one.

## When gh cannot post

Dobby posts with the GitHub CLI (`gh issue create`). If `gh` is missing, not signed in, or you may not post to the repo, Dobby prints a link that opens GitHub's new-issue page with the draft already filled in. Open it and post it yourself.

## What you sent

```
dobby feedback --list
```

Each item you sent, newest first: the date, bug or idea, the title, and the issue link (or "link shown" when you got the prefilled link instead). The log is `feedback.jsonl` in Dobby's data folder.

## Settings

| Key | Default | What it does |
|---|---|---|
| `feedback.repo` | `dapplelight/dobby` | The GitHub repo that receives feedback, as `owner/name`. |
| `feedback.ideas` | `issues` | `issues` files ideas as issues. `discussions` posts them to the repo's Discussions, in the Ideas category. Bugs always go to issues. |
| `feedback.enabled` | `true` | `false` turns `dobby feedback` off. |

Change one with `dobby config set feedback.ideas discussions`. Bugs get the `bug` label and ideas the `enhancement` label, the same labels the issue templates use.
