<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/readme/mark-dark.svg">
  <img src="docs/readme/mark-light.svg" width="72" height="72" alt="">
</picture>

# Dobby

**Your personal AI team. Your rules.**<br>
Free and open source, on your own computer. It builds, tests and reviews, and goes as far on its own as you let it.

You write a ticket. Dobby plans it, builds it in a sandbox, tests it, has it reviewed, and opens a pull request. It runs Claude Code on the plan you already pay for, and your code goes only to your model provider.

[![npm](https://img.shields.io/npm/v/dobby-ai?label=npm&labelColor=171612&color=0d7b43)](https://www.npmjs.com/package/dobby-ai) [![License: MIT](https://img.shields.io/badge/license-MIT-0d7b43?labelColor=171612)](LICENSE) [![Status: public beta](https://img.shields.io/badge/status-public%20beta-ad5118?labelColor=171612)](docs/manual/install.md)

[Website](https://dobby.dapplelight.in) · [Docs](https://dobby.dapplelight.in/docs) · [Your first hour](https://dobby.dapplelight.in/docs/first-hour/) · [Security](https://dobby.dapplelight.in/docs/security/)

<img src="docs/readme/demo.gif" width="640" alt="A one-line ticket goes through a sandboxed build, tests, a code review that catches a bug, and waits for you to merge.">

</div>

## Set up with Claude Code

Copy this into Claude Code:

```
Set up Dobby for me: read and follow https://dobby.dapplelight.in/docs/agent-setup.md
```

```text
$ dobby limits
Running · 5-hour 22% (cap 60%) · week 31% of 50%
5-hour ▕██░░░░░░░░▏ 22%
week   ▕███░░░░░░░▏ 31% (cap 50%)
```

<p align="center"><sub>Dobby paces itself inside your plan. Made-up numbers.</sub></p>

## Quick start

You need macOS or Linux (WSL2 on Windows), Node 24, git, the GitHub CLI and Claude Code, all signed in. [Install](https://dobby.dapplelight.in/docs/install/) has the full list.

```sh
npm i -g dobby-ai
dobby init
dobby add shopfront "Fix the footer spacing" "the footer has 16px padding on phones"
```

On a fresh install Dobby opens pull requests but does not merge them. Run `dobby resume merges` when you are ready. Run `dobby status` to watch your ticket. [Your first hour](https://dobby.dapplelight.in/docs/first-hour/) follows that ticket to a merged pull request.

## What waits for you

Nothing merges without a review, and nothing goes live without your yes. You approve from the terminal, Discord, any MCP client, or the dashboard (v1). [What waits for you](https://dobby.dapplelight.in/docs/what-waits/) lists every case.

Dashboard v1 included: `dobby add dashboard`. A better v2 is coming soon.

## Docs

Everything else is at [dobby.dapplelight.in/docs](https://dobby.dapplelight.in/docs/). `dobby docs` prints the same pages in your terminal.

- [Install](https://dobby.dapplelight.in/docs/install/)
- [Your first hour](https://dobby.dapplelight.in/docs/first-hour/)
- [FAQ](https://dobby.dapplelight.in/docs/faq/)
- [Troubleshooting](https://dobby.dapplelight.in/docs/troubleshooting/)
- [CLI reference](https://dobby.dapplelight.in/docs/cli/)
- [Skills](https://dobby.dapplelight.in/docs/skills/)
- [Contributing](CONTRIBUTING.md)

## Development

```sh
npm install
npm test              # unit tests, fast
npm run test:changed  # only the tests your branch affects; the full suite still runs before merge
npm run e2e           # tickets from start to merge, with a fake Claude and a fake GitHub (tests/e2e); offline
npm run coverage      # everything above, with a line-coverage gate on src/
npm run typecheck
npm run docs          # regenerate the generated manual pages and llms.txt
```

## Contributing

Pull requests are welcome. Start with [CONTRIBUTING.md](CONTRIBUTING.md), and look for issues labelled [good first issue](https://github.com/dapplelight/dobby/labels/good%20first%20issue). Questions and ideas go in [Discussions](https://github.com/dapplelight/dobby/discussions). To report a bug or share an idea from your terminal, run `dobby feedback`: it writes a scrubbed draft and posts only when you say yes ([how it works](docs/manual/feedback.md)). To report a security problem, see [SECURITY.md](SECURITY.md).

## License

MIT. Some skills are copied from other projects and keep their own licenses: see [THIRD_PARTY.md](THIRD_PARTY.md).
