---
title: "Install on Linux or WSL2"
description: "Prepare a Linux machine, a headless server or Windows with WSL2 for Dobby: systemd, the sandbox, sign-ins over SSH and jobs that survive logout."
sidebar: { group: Start, order: 2 }
---

Do these steps first, then follow [Install](install.md).

## On Windows, turn on systemd in WSL2

1. Add this to `/etc/wsl.conf` inside WSL2.

   ```ini title="/etc/wsl.conf"
   [boot]
   systemd=true
   ```

2. Restart WSL from Windows.

   ```bash title="Terminal"
   wsl --shutdown
   ```

:::caution
Keep your repos in the Linux home folder. Under `/mnt/c`, installs and tests are too slow.
:::

## Install the sandbox

1. Install bubblewrap, socat and ripgrep (`rg`). The sandbox runner will not start without ripgrep.

   ```bash title="Terminal"
   sudo apt install bubblewrap socat ripgrep
   ```

2. On Ubuntu 24.04 and later, let bubblewrap past AppArmor. Either relax the setting:

   ```bash title="Terminal"
   sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0
   ```

   or give bubblewrap its own AppArmor profile. Save this as `/etc/apparmor.d/bwrap`, then run `sudo apparmor_parser -r /etc/apparmor.d/bwrap`:

   ```text title="/etc/apparmor.d/bwrap"
   abi <abi/4.0>,
   include <tunables/global>
   profile bwrap /usr/bin/bwrap flags=(unconfined) {
     userns,
   }
   ```

3. On Ubuntu 25.04 and later (26.04 too), the setting above is not enough. Ubuntu ships an AppArmor profile, `bwrap-userns-restrict`, that blocks the user namespace the sandbox runner makes inside bubblewrap's own, even though plain `bwrap` starts. Turn that profile off:

   ```bash title="Terminal"
   sudo ln -s /etc/apparmor.d/bwrap-userns-restrict /etc/apparmor.d/disable/
   sudo apparmor_parser -R /etc/apparmor.d/bwrap-userns-restrict
   ```

Add the sysctl setting to a file in `/etc/sysctl.d/` to keep it after a reboot. The `ln` line keeps the profile off after a reboot. On Fedora, use `dnf` in step 1.

All of these need admin rights. `dobby doctor` and `dobby init` run the real sandbox runner (not plain `bwrap`) and show `✗ sandbox` with this fix when it fails. The error `apply-seccomp: write /proc/self/setgroups ... Permission denied` means the same thing.

## Install Node and Claude Code

```bash title="Terminal"
curl -fsSL https://fnm.vercel.app/install | bash
fnm install 24
curl -fsSL https://claude.ai/install.sh | bash
```

Install the GitHub CLI from GitHub's own apt repository, with the steps at [cli.github.com](https://github.com/cli/cli/blob/trunk/docs/install_linux.md). Do not use `sudo apt install gh` on Ubuntu: its version (2.46) is too old and `dobby ship` fails with `unknown flag: --json`. Dobby needs gh 2.50 or newer, and `dobby doctor` checks it.

<details>
<summary>Alpine and other musl systems</summary>

The database driver compiles during install. Install python3 and a C++ toolchain first.

</details>

## Sign in without a browser

1. Sign in to GitHub. Open the URL it prints on any device.

   ```bash title="Terminal"
   gh auth login --web
   gh auth setup-git
   ```

   The second line lets git push with that sign-in.

   A `GH_TOKEN` variable alone is not enough. `gh` reads it, but git does not, so Dobby's `git fetch` fails with `could not read Username for 'https://github.com'`. Run `gh auth login` once (`echo "$GH_TOKEN" | env -u GH_TOKEN gh auth login --with-token` works without a browser), then `gh auth setup-git`.

2. Sign in to Claude Code. Type `/login` and open the link on another device.

   ```bash title="Terminal"
   claude
   ```

## Keep jobs running after you log out

Run this if `dobby jobs install` says it could not turn lingering on.

```bash title="Terminal"
sudo loginctl enable-linger $USER
```

## Open the dashboard from your laptop

1. Forward the port from your laptop.

   ```bash title="Laptop"
   ssh -L 4710:127.0.0.1:4710 you@server
   ```

2. Print a sign-in link on the server and open it on your laptop.

   ```bash title="Server"
   dobby dashboard link
   ```

## If there is no user systemd

Containers and plain `su` shells cannot install the jobs. Run Dobby inside tmux instead.

```bash title="Terminal"
dobby start
```
