# How to set up a project that is several repositories

Some products are not one repository. A change to an API, its client and the shared contract
between them is one piece of work in three places. A workspace project lets one ticket's
session read all of the repositories, change the ones the ticket touches, and report on them
together.

Use it when a ticket rarely fits inside one repository. For a product that is one repository,
the ordinary `worktree` mode is simpler.

## How it behaves

- **The workspace is a folder holding your own checkouts, one per repository.** Sessions read
  it to understand how the parts fit. They can never edit it, commit in it or switch a branch in
  it, whatever state you left it in.
- **Each ticket gets a folder of its own, which starts empty.** The session works out which
  repositories the ticket involves, then brings in its own copy of each one: a git worktree on
  the ticket's branch (`ticket/abc-12`), cut from the project's base branch.
- **The copy starts from what the remote has now**, not from your last pull: the base branch is
  fetched as the copy is made. If the remote cannot be reached, the copy starts from what this
  computer has, and the session is told.
- **The report lists commits per repository.** Each repository is still reviewed and shipped on
  its own, and the session is asked to say what order they must land in.
- **Closing removes each copy that has nothing uncommitted** and keeps any that does, naming
  it. The ticket branch and its commits always stay in your repository.

What does not apply to a workspace project: the `status`, `pull`, `push` and merge commands in
Slack, and `release`. They act on one repository and here there are several. Push each ticket
branch from its repository yourself.

## Before you start

- The desk is set up and running.
- Every repository of the product is cloned into one folder, one sub-folder each.
- They share a base branch name (for example `main`). A repository without that branch cannot
  be brought into a ticket, and says so.

## Steps

### 1. Add the project

In `~/.config/ticket-desk/projects.json`:

```json
{
  "id": "shop",
  "name": "Shop",
  "channelId": null,
  "repoDir": "/home/you/code/shop",
  "mode": "workspace",
  "worktreeRoot": "/home/you/desk-tickets/shop",
  "baseBranch": "main",
  "profile": "node-web",
  "intake": { "kind": "none" }
}
```

| Setting | Meaning |
|---|---|
| `repoDir` | The workspace: the folder that holds the repositories. Not a repository itself. |
| `worktreeRoot` | Where ticket folders are made. It must not be inside `repoDir`. |
| `baseBranch` | The branch every ticket copy is cut from, in every repository. |

Use plain paths: letters, digits, dots, dashes and underscores. A workspace whose path cannot
be written as a permission rule is refused, because the rule is what protects it.

### 2. Give it standing instructions (recommended)

A session in a workspace needs to be told how the product hangs together: which repository owns
what, the conventions, what must never be done. Keep that in a file of your own, outside every
repository:

```json
"trustInstructions": true,
"instructionsFile": "/home/you/.config/ticket-desk/instructions/shop.md"
```

Without `instructionsFile`, a trusted project's instructions are read from `CLAUDE.md` in
`repoDir`. Use the separate file when the instructions should not be committed anywhere, or
when the workspace folder has no `CLAUDE.md` of its own. The file may not be anywhere a session
writes.

### 3. Restart, check, link

```sh
systemctl --user restart ticket-desk.service
node bin/ticket-desk.mjs doctor
```

`doctor` shows `project shop workspace` with the number of repositories it found. Then, in the
project's Slack channel, invite the desk app and post `link shop`.

### 4. Try it

Start a session from a ticket, or directly with a message in the channel. The first thing its
report should say is which repositories the work involves.

## What a session can and cannot do there

Checked by starting a real headless session with a workspace project's exact settings and
having it try each of these:

| Tried | Result |
|---|---|
| Bring a repository into the ticket | allowed |
| Read a file in the owner's checkout | allowed |
| Edit or create a file in the owner's checkout | refused |
| Write into the owner's checkout from the shell | refused |
| Edit, `git add` and `git commit` in its own copy | allowed |
| `git -C <owner's checkout> commit -a`, and six other spellings of the same | refused |
| `cd <owner's checkout> && git commit` | refused |
| Name a different project to the repo command | refused |
| `git push` | refused |

A session changes folder and runs git as two separate commands (`cd api`, then `git status`).
One command that does both is refused by Claude Code itself, and the session is told so.

## When it does not work

| What you see | Why | Fix |
|---|---|---|
| "is not a repository of this workspace" | The name is not a folder with a git checkout directly inside `repoDir` | `desk-repo list` in the session shows the names; clone the missing one |
| "has no branch … to start from" | That repository has no `baseBranch`, locally or on its remote | Not every repository need take part; create the branch if this one should |
| The copy says the remote could not be asked | No network, or git has no credentials for that remote | It still works from the local base; fetch that repository yourself if it is stale |
| The desk will not start: "cannot be protected by a permission rule" | The workspace path, or the path it really lives at, has a space or other punctuation | Move or rename the folder |
| The ticket folder was kept on close | A copy has uncommitted changes, or the session left loose files in the folder | The message names them; commit or delete, then close again |
