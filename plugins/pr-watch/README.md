# pr-watch

A Claude Code mod that watches the pull requests you author on GitHub or GitHub Enterprise
through the `gh` CLI, and raises the ones that need you: new review feedback, requested
changes, a conflict, failed checks, or a PR that is ready to merge. It shows them in a status
line and a panel, and sends a desktop notification.

This version watches, tells you, posts a reply when you type one, and has Claude prepare a fix
when you ask. It writes nothing to GitHub by itself, pushes nothing you have not approved, and
never merges.

Like cost-ledger, pr-watch is code: a TypeScript hooks module that Claude Code loads and runs
inside the session, not skills or commands for Claude to read.

## Installation

```
/plugin marketplace add bobtat/claude-plugins-public
/plugin install pr-watch@bobtat-public
```

Then:

1. Sign `gh` in to each host you want watched: `gh auth login --hostname github.com`, and the
   same for a GitHub Enterprise host such as `ghe.example.test`.
2. Run `/pr-watch setup` in Claude Code. It reports, for each host, whether `gh` is logged in
   and as whom, the organisations it can see, and the repositories you have open PRs in, as a
   value ready to paste into the `include` setting. It also sends a test notification and says
   why one was not sent.
3. Run `/pr-watch start` in a terminal you leave open. That session becomes the watcher.

## Commands

| Command | What it does |
|---|---|
| `/pr-watch start` | Starts watching in this session. If another session holds the watch, says which machine, since when, and when the watch frees if that session is gone |
| `/pr-watch stop` | Stops watching and releases the watch. In a session that is not watching, says which one is |
| `/pr-watch status` | Opens the panel and prints the status line |
| `/pr-watch dismiss <owner/repo#N or #N>` | Dismisses what is currently raised on one PR. In the watching session the list updates at once; from another session, within about a minute |
| `/pr-watch reply <owner/repo#N or #N> post:<text>` | Posts your text to one watched PR, as you. It first shows the start of your text and asks where it should go: the conversation, or one of the two newest review threads waiting on you. Nothing is posted until you choose. Works in any session, watching or not |
| `/pr-watch replies` | Checks each reply GitHub did not confirm, and says whether it was posted; shows the text of one that was not, or that could not be checked |
| `/pr-watch replies clear` | Removes the replies found not to have been posted |
| `/pr-watch replies clear all` | Removes every unconfirmed reply, including any that could not be checked and may have been posted |
| `/pr-watch handle <owner/repo#N or #N>` | Asks Claude to answer the PR's review comments. Prepares a commit and replies on this machine and tells you when they are ready; sends nothing |
| `/pr-watch fix` | Lists the fixes there are |
| `/pr-watch fix <owner/repo#N or #N>` | Shows what Claude prepared: the change, the replies, what it left to you, and anything to look at twice |
| `/pr-watch fix <ref> push` | Asks you to confirm, then pushes the commit to the PR's branch and posts the replies |
| `/pr-watch fix <ref> drop` | Throws it away |
| `/pr-watch setup` | Checks `gh` for each host, lists your open-PR repositories and tests notifications |

## What it shows

| Where | What |
|---|---|
| Status line | `PR watch: 2 need you · 5 waiting`, with extra parts when something is wrong (see below) |
| Panel | A "Needs you" list, with each PR's category (feedback, untrusted comment, changes requested, conflict, checks failed, ready to merge, merged, closed, pending feedback) and its age, then "Waiting on reviewers", then "Quiet": PRs already approved or with changes requested, with nothing left that needs you. Each row has a link and an Open button. A PR you merge yourself leaves the list without a notification |
| Notifications | One per newly raised item, naming the PR and the category, for example `acme/api#7 needs you: checks failed`. Never a title or comment text. When many arrive at once, one summary, `3 PRs need you` |

Status line parts after the counts. If more than one host has an error, only the first host's, in
alphabetical order, is shown:

| Text | Meaning |
|---|---|
| `showing 200 of 340` | More PRs are open than the watcher reads (see Limits) |
| `gh login expired (host)` | `gh` is no longer signed in to that host; run `gh auth login --hostname host` |
| `gh not found` | The `gh` CLI is not installed or not on the path. Checked on the first poll after `/pr-watch start`, and on every poll until it is found |
| `rate limited (host), retrying` | GitHub is limiting requests; the watcher tries again |
| `can't reach host` / `host timed out` | A network problem or a slow host |
| `some orgs need SSO (host)` | An organisation's PRs are hidden until `gh` is authorised for its SSO |
| `GitHub answered unexpectedly (host)` | The reply could not be read |
| `1 fix ready` | Claude has prepared a fix; `/pr-watch fix` says for which PR. Shown as the next one is |
| `1 reply unconfirmed` | GitHub did not confirm a reply you sent; `/pr-watch replies` checks it. Shown on its own when there is nothing else to show, and after the whole-line states below |
| `notifications failing` | No notifier worked; `/pr-watch setup` shows why |

Whole-line states:

| Text | Meaning |
|---|---|
| `PR watch: watcher stopped 12 min ago` | No session is watching; run `/pr-watch start` |
| `PR watch: watcher stalled, last poll 14 min ago` | The watcher holds the watch but has not polled in over twice the interval |
| `PR watch: another session took over` | This session lost the watch to another one |
| `PR watch: can't save state` | The store refused a write |
| `PR watch: state is from a newer pr-watch` | A later version of pr-watch saved the list; this one leaves it alone and does not poll. Update pr-watch |
| `PR watch: poll failed while polling` | Something unexpected ended the last poll; the next one tries again |

### Whose comments count

A comment is raised as feedback when its author is someone you asked to review the PR, a code
owner GitHub asked to review it, a member of a small team asked to review it (see
`teamExpansionLimit`), or listed in `trustedReviewers`. Anyone else's is raised as "untrusted
comment", so a stranger's comment is never presented as feedback to act on. Seeing teams needs
the `read:org` scope: `gh auth refresh --hostname github.com --scopes read:org`.

### Replies

```
/pr-watch reply acme/api#7 post:Good catch, fixed in the last commit.
```

- **Only what you type is sent.** The reply is posted as written, with a hidden marker at the
  end (`<!-- pr-watch:… -->`) that lets pr-watch recognise it. Nobody sees the marker unless
  they edit the comment or read its source. A reply run by another plugin or a remote client
  is refused.
- **A check for secrets and personal details** runs first. A reply that seems to hold a key or
  token, a long random string, an email address, a phone number or a home-folder path is
  refused; post it on GitHub if you meant it. The check cannot catch everything, so read what
  you post.
- **A reply is sent once.** If GitHub does not confirm it (the network dropped, or Claude Code
  was closed), pr-watch never sends it again by itself. Its text stays in pr-watch's store on
  this machine until `/pr-watch replies` finds it on GitHub or you clear it. A reply found not
  to have been posted can be sent again by typing it again.
- **If you have an unsubmitted review** on the PR, a reply to a thread may be added to that
  review; pr-watch says so, and you submit it on GitHub.

### Fixes

```
/pr-watch handle acme/api#7       or the Handle button in the panel
/pr-watch fix acme/api#7          read it
/pr-watch fix acme/api#7 push     confirm, and it is sent
```

- **What it answers:** review comments from people whose comments count (above). Not conflicts,
  failing checks, or anyone else's comments.
- **What Claude can touch:** a fresh copy of the PR's branch, through pr-watch's own tools. It
  can read that copy, change files the PR already changes, and add test files. It has no shell
  and no network, and cannot see the rest of your disk. The comments, the code it reads and
  what it writes go to your model provider, as with any Claude Code work.
- **Nothing is run.** Tests and builds are left to the PR's own checks after the push.
- **You read it first.** `/pr-watch fix` points out changes to build files, dependencies,
  anything that reaches the network, and what looks private. It cannot notice everything.
- **The push** goes only to the PR's own branch, never forced, and not at all if the branch has
  moved or the PR has closed. The commit carries the name and email of your own latest commit on
  that PR. Each reply ends "Reply written by *you*'s Claude session".
- **One at a time.** Each session prepares one fix at a time. Closing it loses a fix being
  prepared; one that is ready can be sent from any session.
- **Cost:** one agent for each request.
- **Where it is kept:** `.pr-watch/jobs` in your home folder, until it is sent or thrown away.
  You can delete that folder when no fix is under way.

### What `[auto]` means

The panel marks an item `[auto]` when a later version of pr-watch would handle it by itself.
**Nothing is handled by itself yet**: ask for a fix with `/pr-watch handle`. An item that would stay yours for a
reason that is not obvious shows it, for example `feedback (possibly handled by you)` when you
pushed or replied while nothing was watching.

## Settings

Set in `/config` under `pr-watch`.

| Setting | Default | Meaning |
|---|---|---|
| `hosts` | `github.com` | Host names to watch, separated by commas or spaces; letters, digits, dots and dashes only. `gh` must be signed in to each |
| `include` | empty | Watch only these owners (`acme`), repositories (`acme/api`) or pull requests (`acme/api#7`). Empty watches every PR you author |
| `exclude` | empty | Never watch these, written as for `include` |
| `includeDrafts` | off | Watch draft pull requests too |
| `trustedReviewers` | empty | Logins whose comments are treated as feedback to act on. Reviewers you asked, and code owners, count without being listed |
| `teamExpansionLimit` | 10 | A team asked to review counts as trusted reviewers only if it has at most this many members (0 to 99; 0 counts no team) |
| `rebaseApproved` | on | Whether a conflict on an approved PR is marked `[auto]` |
| `pollMinutes` | 5 | How often to ask GitHub for changes (at least 2, at most 1440: one day) |
| `quietMinutes` | 10 | How long a pull request must stay unchanged before a new item for it is raised |
| `notify` | `on` | `on` sends a desktop notification when a pull request needs you; `off` sends none |
| `openPanel` | `watcher` | `watcher` opens the panel in the session that watches, `all` in every session, `never` only on request |

## Limits

- **Sends only what you approve.** It writes to GitHub only a reply you typed, or a fix and
  replies you confirmed.
- **Fixes** need `git` as well as `gh`, and a copy that downloads within ten minutes. A PR with
  more than 100 files can be fixed only in its first 100.
- **Replies:** 20,000 characters at most, to the newest threads only. At most 20 unconfirmed
  replies are kept; with more, new ones are refused until you check or clear them.
- **One watcher per machine.** Each machine keeps its own list. Windows and WSL on the same
  computer count as two machines, so run the watcher in only one of them.
- **200 open PRs per host.** If you have more than 200 open PRs on one host, the newer ones
  are not watched, and the status line says `showing 200 of N`.
- **Very busy PRs** are marked `(partial)`, because only a bounded window of their comments is
  read. In such a PR a comment in a busy thread can drop out of the list, or come back and be
  raised again. A comment that becomes unanswered again without a new comment (a thread
  reopened, or your reply scrolled out of view) is not listed again. An edit to the newest
  comment of an item does not notify again.
- **The store** is pr-watch's own and holds 4 MiB. pr-watch's state was about 1 MB for 200
  busy PRs in testing; that is a measurement, not a bound.
- **A host removed from `hosts`** has its PRs hidden, not deleted; adding the host back shows
  them again.
- **PRs that leave the search but stay open** (for example in an archived repository) are
  looked up at most once an hour, and at most 10 such lookups run per poll. The same holds for
  asking who reviews each PR, which is also asked again after a push.
- **The watch lock.** Closing the watcher session releases it. If Claude Code is killed, the
  lock goes stale and another session can start watching after 5 minutes.
- **Managed policy.** If your organisation sets `allowManagedModsOnly`, user-installed mods are
  refused and pr-watch will not load; ask your administrators.
- **Notifications.**
  - Windows: a PowerShell toast, shown under Windows PowerShell's name. A Group Policy
    execution policy or Constrained Language Mode can block it; `/pr-watch setup` shows why.
    Claude Code's own notification is the fallback.
  - WSL: the same toast, sent through `powershell.exe` on the Windows side.
  - macOS: if notifications are off for the terminal or Script Editor in System Settings,
    `osascript` succeeds but no banner appears.
  - Linux: needs `notify-send`.

## Development

```
claude plugin validate plugins/pr-watch
claude plugin test plugins/pr-watch
```

`tsc -p plugins/pr-watch` type-checks it once Claude Code has loaded the mod from the folder
(for example with `claude --plugin-dir plugins/pr-watch`).

## License

MIT
