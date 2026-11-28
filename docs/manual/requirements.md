---
title: "Requirements"
description: "The operating systems, tools, sign-ins and disk space Dobby needs."
sidebar: { group: Reference, order: 8 }
---

The short list is on [Install](install.md#you-need). This page has the details, including versions, Linux extras and disk space.

## The basics

- macOS or Linux
- Node 24 or newer
- GitHub CLI 2.50 or newer, signed in (on Ubuntu install it from GitHub's apt repo: Ubuntu's own `gh` is too old)
- Claude Code on a Pro or Max plan, or an Anthropic API key

## Full details

| Need | Details |
|---|---|
| Operating system | macOS, or Linux with systemd. Windows through WSL2 with systemd on. |
| Shell | zsh or bash. |
| git | With `user.email` set. |
| GitHub | Repos on github.com. GitLab, Bitbucket and GitHub Enterprise are not supported. |
| Claude | Claude Code only today. Other agent harnesses are coming. Bedrock and Vertex AI are not supported. |
| Linux sandbox | bubblewrap, socat and ripgrep (`rg`). On Ubuntu 25.04 and later also turn off the `bwrap-userns-restrict` AppArmor profile, see [Install on Linux or WSL2](install-linux.md#install-the-sandbox). |
| Alpine and other musl systems | python3 and a C++ toolchain, to build the database driver. |
| Disk | 15 GB free recommended, on a local disk, not NFS or SMB. Below that `dobby doctor` shows a warning, and builds can still run until the disk fills. |
| Admin rights | Not needed. |

## Optional extras

Discord for buttons and briefs, Tailscale for the dashboard on a phone, graphify 0.9.112 or later for code maps.

:::note
Nothing runs while the computer sleeps.
:::
