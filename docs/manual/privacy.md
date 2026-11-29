---
title: "Privacy"
description: "What Dobby and this website collect, what they never collect, where it goes and how to turn it off."
sidebar: { group: Reference, order: 11 }
---

Dobby runs on your own computer. Your code, tickets, prompts and pull requests stay on your machine and in the accounts you connect (GitHub, your Claude plan, your chat app). We never see them.

There are only two things we can ever receive: optional stats from the app, and simple counts from this website.

## The app

Dobby sends nothing to us unless you say yes. During `dobby init` it asks about two things, and both start off:

- **Crash reports.** When Dobby hits an unexpected error: the error type, the lines in Dobby's own code where it happened, and the command that failed. At most 10 a day.
- **Usage stats.** At most one batch a day: which setup steps passed, rough counts (always ranges, like "3-5 tickets shipped"), and which features and settings you use.

Each comes with a random install id, the Dobby version, your operating system, your Node version and the date (no time).

[Crash reports and usage stats](stats.md) lists every field that can be sent. The collector refuses anything not on that list.

### Never sent

Your code, repo or project names, file paths, ticket or pull request text, prompts, model output, URLs, usernames, emails, hostnames, tokens, error messages or exact times. The collector does not store your IP address.

### See it and turn it off

- `dobby stats` shows what is on. `dobby stats off` turns both off.
- `dobby stats show` prints exactly what the next send would carry. `dobby stats log` prints everything already sent.
- `dobby stats reset-id` gives you a new random id, so new stats cannot be linked to old ones.
- Setting `DO_NOT_TRACK`, `DOBBY_STATS=off` or `CI` stops all sending, whatever the switches say.

## This website

The site counts four things: copies of the install command, clicks on a few buttons, whether a visit reaches Get started, and the kind of site a visit came from (search, social, GitHub, direct or other, never the address).

It sets no cookies, keeps no id and stores no IP address. It stores only a total per day. Do Not Track in your browser turns it off.

## Where it goes

Stats and site counts go to a small collector on Cloudflare run by Dobby's maintainer. Records older than 180 days are deleted automatically. We do not sell, share or rent any of it, and we use it only to find where setup breaks and what to fix next.

The website and the collector run on Cloudflare, which handles the traffic under [its own privacy policy](https://www.cloudflare.com/privacypolicy/). The code lives on GitHub and the package on npm, each under its own policy.

## Services you connect

Dobby works through accounts you set up yourself: Claude (or another model provider), GitHub, and optionally Discord, Slack or Telegram. What Dobby sends to them goes straight from your machine under your own agreement with each service. None of it passes through us.

## Questions or removal

The install id is random and not tied to you, so we cannot look you up. To have your rows removed, run `dobby stats show`, copy the `install` value and open an issue on [GitHub](https://github.com/dapplelight/dobby/issues) asking for removal. Running `dobby stats off` stops new data straight away.

If this page changes, the change shows in the [changelog](https://github.com/dapplelight/dobby/blob/main/CHANGELOG.md).
