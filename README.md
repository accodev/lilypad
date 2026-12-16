# lilypad

[![npm](https://img.shields.io/npm/v/@accodev/lilypad)](https://www.npmjs.com/package/@accodev/lilypad)
[![npm downloads](https://img.shields.io/npm/dm/@accodev/lilypad)](https://www.npmjs.com/package/@accodev/lilypad)
[![ci](https://github.com/accodev/lilypad/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/accodev/lilypad/actions/workflows/ci.yml)
[![e2e](https://github.com/accodev/lilypad/actions/workflows/e2e.yml/badge.svg?branch=main)](https://github.com/accodev/lilypad/actions/workflows/e2e.yml)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/accodev/lilypad/badge)](https://scorecard.dev/viewer/?uri=github.com/accodev/lilypad)
[![license](https://img.shields.io/github/license/accodev/lilypad)](LICENSE)

lilypad keeps your GitHub pull requests in a band above the prompt, with their state, checks and reviews, and keys to approve, re-run or open them. It works in Claude Code and in Pi.

It pairs with [pullywog](https://github.com/accodev/pullywog), which draws the references in replies as chips: with both installed, a plain click on a chip tracks it here. Without pullywog, `/lilypad track` does the same.

![The tracked PRs, with the keys for the selected one](https://raw.githubusercontent.com/accodev/lilypad/screenshots/band.png)

## How it works

The details come from one GraphQL query per repo, sent straight to GitHub with the token `gh auth token --hostname github.com` gives (kept in memory only), or through `gh api graphql` when there is no token. lilypad checks a repo every 10 seconds while a PR's checks run, its mergeability is unknown or a review is requested; each check that finds nothing changed doubles the wait, up to 5 minutes, and a change brings it back to 10 seconds. Your own tracked PR that cannot merge yet (conflicts, blocked, behind) keeps its repo at every 5 seconds with no backoff, so an approval or a resolved conflict shows as soon as GitHub has it. Once it can merge, it leaves that rate. That costs about 720 API points an hour for each repo holding such a PR, per session. When fewer than 1000 points of your hourly GitHub quota are left, it drops back to 10 seconds and backs off like any busy PR, until the quota recovers. Settled PRs are checked every 5 minutes, and a merged PR is not checked again. Failed checks back off the same way. When GitHub reports a rate limit, lilypad sends nothing until the time GitHub gives (a minute when it gives none) and shows when it will try again.

## Tracking PRs

`/lilypad track`, or a plain click on a pullywog chip, tracks a PR or issue in a band above the prompt, between two dotted lines. The top line counts the tracked PRs and the ones that need you. The band lists them in this order:

- need you: your review is asked for, or your own PR fails its checks or got changes requested
- waiting: open, with nothing for you to do yet
- done: merged or closed

Each chip shows the state dot, the number and the title. A mark after the title of your own open PR: a green ⇡ when GitHub reports it ready to merge, a yellow ⇡ when it can be merged but some checks fail, a red ⇞ when it has merge conflicts with its base. The bottom line shows the selected PR's author, age and checks, and its keys; it stays one row, so selecting a PR never moves the prompt.

Sessions in the same GitHub repo share one list, worktrees included.

To act on a PR, move to the band with its focus key, pick a chip with ↑ ↓, and press one of these keys:

| Key | Effect |
|---|---|
| `a` | Approves the PR. Press it twice: the first press arms it. |
| `r` | Opens the PR to request changes, which need a comment. |
| `f` | Re-runs the failed checks. |
| `o` | Opens the PR or issue on GitHub. |
| `c` | Copies the link as rich text for chats such as Teams. |
| `x` | Stops tracking it. |

In Claude Code the focus key is Ctrl+X, then Tab, unless `abovePrompt:focus` is bound to another key in `~/.claude/keybindings.json`. In Pi it is Alt+A. Esc goes back to the prompt.

In Claude Code the band folds with Claude Code's own `[-]` above it, or Ctrl+X Ctrl+A. In Pi a click on `[-]` or `[+]` at the end of the top dotted line folds and unfolds it.

## Install

lilypad needs the GitHub CLI, `gh`, signed in to an account that can read the repos:

1. Install gh: https://cli.github.com
2. Run: `gh auth login`

Until then, the band's chips show a gray `?`, and `/lilypad help` says which step is missing. lilypad picks up the change within 5 minutes, with no restart.

### Claude Code

```sh
claude plugin marketplace add accodev/lilypad
claude plugin install lilypad@lilypad
```

Run `/reload-plugins` to load it. It needs Claude Code 2.1.327 or later. For the clicks, add pullywog too:

```sh
claude plugin marketplace add accodev/pullywog
claude plugin install pullywog@pullywog
```

### Pi

```sh
pi install npm:@accodev/lilypad
pi install npm:@accodev/pullywog
```

Run `/reload` to load them. pullywog is optional here as well.

If you use pullywog, lilypad needs pullywog 4.0.0 or later: update pullywog first. pullywog 3 draws its own band, and in Pi both bind `Alt+A`.

The two mods ask GitHub separately, so a chip can lag the band by a few minutes.

Pi's regular mode, tmux, Zellij and Screen send no mouse events. There `/lilypad track` and `Alt+A` replace the clicks.

## Commands

Both agents have one command, `/lilypad`, with these subcommands:

| Command | Effect |
|---|---|
| `/lilypad` or `/lilypad help` | Shows what the marks and keys mean, and whether lilypad can read GitHub: signed in, signed out, gh missing or rate limited, and when it checks next. |
| `/lilypad track #1234` | Tracks a PR or issue: `#1234`, `owner/repo#1234` or a GitHub link. A bare `#1234` is in the session folder's repo. With no reference it lists this session's references; Pi lets you pick one. |
| `/lilypad untrack #1234` | Stops tracking it. |

Before lilypad, pullywog 3 had these as `/pullywog track` and `/pullywog untrack`. Its tracked lists do not carry over.

## Settings

| Option | Default | Effect |
|---|---|---|
| `bandPerRow` | `3` | Tracked PRs in a row of the band, 1 to 6. |
| `shareTracked` | `true` | One list per repo. Off, each session keeps its own. |

In Claude Code, set them in `/plugin`, or from the shell:

```sh
echo '{"bandPerRow": 4}' | claude plugin configure lilypad@lilypad --values-stdin
```

In Pi, put them under a `lilypad` key in `settings.json`, for example `"lilypad": { "bandPerRow": 4 }`.

## Development

The checks that CI runs on every push and pull request:

```sh
claude plugin validate .
claude plugin test .
npm ci
npm run typecheck:pi
npm run test:pi
```

The end-to-end tests drive real Claude Code and Pi sessions in a terminal, with pullywog loaded beside lilypad from `PULLYWOG_DIR` or `../pullywog` (run `npm ci` there for Pi). A fake model writes the replies, so they need no API key:

```sh
npm ci
npm run e2e:claude
npm run e2e:pi
```

Each screen is saved as text in `e2e-out/`. CI runs both on every pull request that touches `claude/`, `pi/` or `tests/e2e/`.

The README images come from `scripts/screenshots.ts`, which draws them on made-up repos and people:

```sh
node --experimental-strip-types scripts/screenshots.ts out
```

The design notes are in `docs/handover.md`, the repo rules in `AGENTS.md`.
