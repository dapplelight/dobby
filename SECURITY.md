# Security

## Report a problem privately

If you find a security problem in Dobby, please do not open a public issue or discussion.

Use GitHub's private vulnerability reporting instead:

1. Go to the [Security tab](https://github.com/dapplelight/dobby/security) of this repository.
2. Choose **Report a vulnerability**.
3. Say what you found, how to reproduce it, and what you think it could allow.

Only you and the maintainers can see the report. We will answer there.

## What to expect

We read every report, tell you whether we agree it is a problem, and work on a fix. We will tell you when it ships. If you want to be named in the release notes, say so. Otherwise we keep your name out.

Please give us a reasonable time to fix the problem before you write about it in public.

## What counts

Dobby runs builders in an operating-system sandbox and keeps credentials away from them. These are the problems we most want to hear about:

- A builder getting network access, credentials or files outside its work folder.
- A way to merge, deploy or run a migration without the approval that should be needed.
- Secrets or private text ending up in a log, a pull request or a message.
- A comment or ticket text that makes Dobby run a command it should not.

How the sandbox works is described in [docs/manual/security.md](docs/manual/security.md).

## Versions

Dobby is in public beta. Fixes go into the newest release. Please check that the problem still exists there before you report it.
