---
title: "Upgrade"
description: "Upgrade Dobby to the latest version and point the background jobs at it."
sidebar: { group: Guides, order: 13 }
---

Upgrade takes a minute. Your tickets, settings and secrets stay where they are.

1. Install the latest version.

   ```bash title="Terminal"
   npm i -g dobby-ai@latest
   ```

2. Point the background jobs at it.

   ```bash title="Terminal"
   dobby jobs install
   ```

3. Check the version.

   ```bash title="Terminal"
   dobby --version
   ```

`dobby --version` should print the new number. If you use `dobby start` instead of the jobs, stop it and start it again. If something looks wrong after the upgrade, run `dobby doctor` (see [Fix common problems](troubleshooting.md)).
