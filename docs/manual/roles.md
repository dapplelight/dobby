---
title: "Roles"
description: "The six main roles, the supporting roles that run when needed, and why each one is a separate run with its own rules."
sidebar: { group: Concepts, order: 2 }
---

Dobby has six main roles, plus supporting roles that run when needed. Each is a separate Claude Code run with its own rules, model and tools.

A role cannot do another role's job. The Tester cannot change code, and the builder cannot merge.

```bash title="Terminal"
dobby role show builder
```

The Team page in the dashboard shows the same rules. Role files use the short names in the table.

## The six main roles

| Role | Short name | Does |
|---|---|---|
| Engineering Manager | `lead` | Queues up to 3 backlog tickets per run and writes up to 3 new ones. |
| Builder | `builder` | Writes one ticket's change on its own branch, in the sandbox. |
| Tester | `checker` | Checks the work against the done-when line. Reads files only. |
| Code Reviewer | `reviewer` | Reviews every pull request Dobby opens. |
| Product Manager | `product-manager` | Ranks problems against your goals and writes specs for large tickets. |
| Chief of Staff | `chief-of-staff` | Sends a brief every morning and evening. |

### Engineering Manager

Plans the work. For a new project, it lets you choose which first tickets to queue.

### Builder

Has no network and no credentials. For some tickets it works as a web, mobile or backend engineer.

### Tester

Tries to find why a change should not pass, before the review. On UI tickets it can take Playwright screenshots.

### Code Reviewer

Posts findings on GitHub. It reviews your pull requests too when you ask. See [Review commands in a PR](reviews.md).

### Product Manager

Turns problems into idea cards. You turn an idea into a ticket or drop it.

### Chief of Staff

The brief says what needs you, what shipped and what is building.

## Project skills

A project can give a role skills from its own repo. Put the skill in the repo's `.claude/skills/<name>/SKILL.md`, then add a line to the project's `dobby.md`:

```yaml title="dobby.md"
skills_builder: animate-expo, tdd
skills_checker: react-native-accessibility
skills_reviewer: react-native-accessibility
skills_designer: impeccable
```

The run is told the names and loads each skill when the work needs it, so a ticket that does not need a skill pays nothing for it. Other projects never see them. Names with no `SKILL.md` in the repo are skipped.

## Device check

A mobile project can have a UI ticket tried on a real Android phone before review. Add four lines to the project's `dobby.md`:

```yaml title="dobby.md"
device_build: cd apps/mobile && npx expo run:android --variant release --no-install
device_apk: apps/mobile/android/app/build/outputs/apk/release/app-release.apk
device_package: com.example.app
device_serial: adb-XXXX._adb-tls-connect._tcp
```

After the Tester passes a UI ticket, Dobby builds the app on your machine, installs it on that phone over adb and opens it. The Device Tester then taps through the done-when line and takes screenshots. A crash or a fail goes back to the builder like a Tester fail. Screenshots stay in Dobby's data folder, under `device/`.

The Device Tester's only command is `bin/dobby-adb`. It can tap, swipe, type, press Back or Home, read the screen and take screenshots, for that one phone and that one app. It cannot install, uninstall, pull files, change settings or use the shell. Dobby does the install itself.

If the phone is off or not reachable, the check is skipped with a note. It never fails the ticket. Checks run one at a time.

## Custom roles

You can add a role of your own by writing one file. Put it in the `roles` folder next to your config file (`~/.config/dobby/roles/` on macOS and Linux), so an upgrade never overwrites it. A file named after a built-in role (such as `checker.md`) is your edited copy of that role. Any other name is a custom role.

A custom role runs on a ticket after the Tester passes, before the pull request opens. It runs in the builder sandbox. The guard lets it run only the commands you list. Changes to files you allow are committed to the ticket's branch, and changes anywhere else are undone. The Code Reviewer then reviews the pull request as usual, and you approve it. A custom role cannot merge, approve or review.

This example is a Device QA role that tests on an Android emulator:

```markdown title="~/.config/dobby/roles/device-qa.md"
---
model: sonnet
tools: Read, Grep, Glob
commands: adb, maestro
files: .maestro/**
locks: ANDROID_SERIAL=emulator-5554
max: 1
wait: 60
projects: myapp
tickets: 851-855, 877
label: device-qa
skills: maestro-flows
---
You are the Device QA. Build nothing. Use maestro flows and adb on the emulator to check
the ticket's done-when line on the running app. Write or update a flow under .maestro/ for
what you tested, run it, and say what you saw.
```

| Line | What it does | Default |
|---|---|---|
| `model`, `effort` | The model the role runs on, and its effort. | `sonnet` |
| `tools` | The tools it may use. Choose from `Read`, `Grep`, `Glob`, `Bash`, `Edit` and `Write`. | `Read, Grep, Glob` |
| `commands` | The only shell commands it may run, separated by commas. `adb` allows `adb` with any arguments. `dobby`, `claude`, `gh`, `sudo` and `*` are refused. | none (no shell) |
| `files` | Paths it may change, as globs inside the repo. Changes to other files are undone. | none (changes no files) |
| `locks` | Resources it holds while it runs. `NAME=value` also sets that variable for the run, and the guard refuses any command that changes it. | none |
| `max` | How many runs of this role can happen at once, from 1 to 8. | `1` |
| `wait` | Minutes to wait for a free slot and the locks before skipping the ticket. | `60` |
| `projects` | Only tickets of these projects. | every project |
| `tickets`, `label` | The tickets it takes: by number or range, or with `[label]` in the ticket title. Leave both out to take every ticket. | every ticket |
| `skills` | Skills added to its instructions. Dobby looks in the repo's `.claude/skills/<name>/SKILL.md` first, then in Dobby's own `skills/`. | none |
| `stage` | When it runs. Only `check` for now: after the Tester passes. | `check` |

The text below the `---` block is the role's instructions. Dobby adds the ticket's title and done-when line. The role ends with one line of JSON: `{"pass": true|false, "reason": "..."}`. If it fails, the ticket goes back to the builder, like a Tester fail. If it could not run, for example because the locks stayed busy past `wait`, the ticket shows a note and continues.

### Android devices

A role whose `commands` include `adb` or `maestro` must pin an emulator: `locks: ANDROID_SERIAL=emulator-5554`. Dobby refuses a real phone's serial here. Use the [device check](#device-check) for a real phone.

While the role runs, the guard enforces these rules:

- `adb` works only on the pinned emulator. `adb -s <other>`, `-d`, `-e`, `-t`, `-H` and `connect`, `pair` or `tcpip` are refused.
- `maestro` must name the emulator: `maestro --device emulator-5554 test .maestro/flow.yaml`.
- Any command that sets or unsets `ANDROID_SERIAL` is refused.

A role that pins an emulator does not run in the OS sandbox: the sandbox hides the Android SDK, `~/.android` and `~/.maestro`, and on Linux it gives the role a private localhost that cannot reach the adb server. Like the device check, it gets the credential scrub and the guard's command list instead. `DOBBY_BUILDER_SANDBOX=off` turns the scrub off too.

With `max: 1` and the lock, only one Device QA run uses the emulator at a time. Start the emulator yourself before Dobby picks up the tickets.

### Check your files

```bash title="Terminal"
dobby role list
```

This shows each custom role, the tickets it takes and what it may do. It also names any file with a mistake, and why. Dobby skips a file that has a mistake.

## Supporting roles

| Role | Does |
|---|---|
| Designer | Writes the screen spec for a UI ticket. |
| Onboarder | Reads a new project and writes its rules, tickets and ideas. |
| Front Desk | Answers your chat messages and proposes actions. |
| Program Manager | Checks a finished program of tickets against its plan. |
| Product Manager (one area) | Digs into one product area. |
| Brainstorm | Talks an idea through with you. It never builds. |
| Company | Turns your notes into work rules for every agent. |
| Engineer (web, mobile, backend) | The builder's specialties. |

### Coach

Each night, finds one mistake the team keeps making and proposes a fix for it. It reads the last 24 hours of failed builds and the last 7 days of Code Reviewer findings. If one mistake shows up three or more times (set how many with `coach.minRepeats`, and how many days of findings it counts with `coach.windowDays`), it proposes one new rule or fix for the teammate that made it. It arrives as a pull request that you approve, with an Undo button. If nothing repeated, it posts nothing. (It was called the Talent Scout.)

Looking for new skills on the web is a separate weekly job, off by default: turn it on with `coach.skills` in the [configuration](config.md#coach).

Turn Coach off with `coach.enabled` in the [configuration](config.md#coach). `scout.*` keys still work.
