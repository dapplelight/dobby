# Syncing the public repo

The public repo (`repository.url` in `package.json`, today `dapplelight/dobby`) is a copy of `main` with the owner's private files left out. `npm run sync:public` builds that copy, checks it, and shows what would change. It never pushes unless you add `--push`.

## Dry run (the default)

```
npm run sync:public
```

It does this:

1. Clones the public repo into a temporary folder.
2. Replaces its files with the generic files of `main` (`git archive`, so uncommitted edits never go). Left out: `.claude/`, `graphify-out/`, `.env*`, handoff folders and files, `projects/`, `company.md`, `NOTES.md`, `assets/`, audits, research and the other owner files listed in `EXCLUDE` in `bin/public-cut.mjs`. That list is the one place to add or remove a private path.
3. Scans every file that goes public for secrets (private key blocks, GitHub, Anthropic, OpenAI, Slack, AWS and Discord token shapes) and for the owner's private words: your GitHub accounts, client names, Discord app names, home folder paths, personal email addresses and anything in `~/.config/dobby/private-terms.txt`. Example names such as `/Users/jane/x` or `a@gmail.com` are not hits.
4. Prints the diff against the public repo's default branch as a file list with line counts.

A hit prints `file:line: what`, never the value. Clean the source on `main`, then run again. The exit code is 1 when there are hits.

Options (after `--`): `--ref <ref>` builds from another ref (default `main`), `--remote <url>` syncs to another repo, `--keep` leaves the temporary clone so you can run `git diff --cached` in `<printed folder>/public` and read the full patch.

## Pushing

Read the dry run first, then:

```
npm run sync:public -- --push
```

It makes one commit, "Sync from main (<short sha>)", on the public repo's default branch and pushes it. It refuses when the scan has hits, and does nothing when the public repo already matches. Run it yourself: it publishes to a public repo, so Dobby's agents never do.

Files that exist only in the public repo show up as deleted in the diff. If one should stay, add it to `main` first.

`bin/public-cut.mjs <out-dir>` is the older first-release cut: it builds a fresh one-commit copy with no history.
