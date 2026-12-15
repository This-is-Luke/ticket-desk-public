# Using the desk, day to day

The desk sits in Slack. Everything you do, you do by pressing a button or typing a word in a
Slack channel or thread.

Through this page, **approver** means a person allowed to start work on a project — that is
you, on your own desk — and **requester** means anyone who files a ticket.

## The two doors

**The Linear door** is for everybody else. Anyone in your Linear workspace files a ticket in a
project the desk watches. Within a minute or so a card for it appears in that project's Slack
channel, with the title, who filed it, a link to it, and any files they attached copied into
the card's thread so you can read them in Slack.

Nothing runs. The card waits for you.

- **Start work** begins it, with the ticket as the request.
- **Dismiss** says no. The card is marked as dismissed and that is the end of it.
- **Replying in the card's thread** also begins it, with your reply as the instructions. Use
  this when the ticket needs a steer: "do only the first part", or "the real problem is in the
  importer".

If a ticket arrives while your computer is off, the card says so when it appears, and tells you
when the ticket was filed.

Two things the Linear door does not do, so you are not waiting on them:

- **It starts from the moment the desk was first set up.** Tickets filed before that never
  appear; ask for them to be re-filed, or just say what you need in the channel.
- **A ticket has to be filed in the project the desk watches.** One filed somewhere else and
  moved into the project afterwards does not appear either.

When many tickets arrive at once, the desk posts the first twenty and says in one line how many
are still waiting. The rest follow as you deal with those, oldest first.

**The Slack door** is yours. Write a message at the top level of a project's channel — not in a
thread — and work starts straight away with that message as the request. Attach files to it and
they go along with it. This is the quickest way to ask for something yourself.

Both doors check the same two things: that you are an approver of that project, and that you
are in that project's channel. Nothing else can start work, and there is no setting that means
"anybody".

## In a thread

Once work has started, the thread under the card is the conversation. Type a word on its own to
give an instruction to the desk; type anything else and it goes to the session as your next
message.

| You type | What happens |
|---|---|
| anything else | Goes to the session as your next message. If it is in the middle of a turn, it is queued and picked up when that turn ends. |
| a file | Saved on your computer and handed to the session along with your message. |
| `status` | How long it has been going and the last thing it did. |
| `stop` | Ends the turn that is running now. The session itself survives — reply again to carry on. |
| `terminal` | Opens the session in a terminal window on your computer so you can take over by hand. There you have your own permissions, not the session's — and it still carries the ticket's conversation, so read what it proposes before agreeing to it. The desk's own tokens are kept out of that window. |
| `close` | Ends the thread. |
| `effort` | Says how hard this session is set to think. `effort high` (or `low`, `medium`, `xhigh`, `max`, `default`) changes it from the next turn. |
| `model` | Says which Claude model this session is on. `model opus` (or `fable`, `sonnet`, `haiku`, `default`) changes it from the next turn. |
| `wrap` | Consolidates and closes: the session writes a handover, you choose whether to merge, then everything `close` does. See *Wrapping up* below. |
| `reopen` | Brings a closed thread back, session and all, if you closed it too soon. |
| `ship` | Posts the ship card again (with its buttons) when the last report said the work is ready: for when the card was missed or never arrived. |
| `failed` | QA failed this task. Closes the attempt and records it, sends the ticket back to the start of the board, and offers a **fresh** attempt. `failed: it still crashes on save` passes the reason on; `failed go` starts the new attempt straight away. See *When QA fails a task* below. |

`close` is worth knowing properly. It stops anything running, shuts the windows that session
opened, puts away the copy of the code it was working in (keeping it if there is uncommitted
work in there; the branch is always kept), and locks the thread. Before any of that it writes a
record — what was asked, what was committed, the whole conversation — into the desk's archive
folder on your computer, and attaches that record to the thread. Slack cannot archive a thread,
so the record and the lock stand in for it. On a card nobody ever started, `close` simply
dismisses it.

Some projects also have **Promote** and **Roll back** buttons on their deploy cards. They only
appear where somebody has deliberately turned them on, and they run that project's own release
process rather than anything on your computer.

## Three kinds of project

How a project was added decides where its sessions run, and it changes one thing you will
notice.

- **A separate copy per ticket** (the usual choice). Each request gets its own copy of the code
  on its own branch, so several can run at once and your own checkout is never touched. `close`
  puts that copy away and keeps the branch.
- **The folder itself.** Some projects cannot be copied — a game engine with tens of gigabytes
  of build data, for instance — so the session works in your checkout as it is, commits there,
  and never switches branch. Such a project takes **one session at a time**: ask for a second
  and the desk refuses, naming the one that has it. Close that thread and the folder is free
  again. `close` never deletes or moves your checkout.
- **Several repositories together.** For a product that is not one repository. The session reads
  all of them, brings its own copy of each one it needs to change into the ticket's folder, and
  reports on them together. Your checkouts are never touched. Setting one up is in
  [workspace.md](workspace.md).

## In a channel

At the top level of a channel, rather than in a thread:

| You type | What happens |
|---|---|
| `status` | Whether your computer is on and what it is working on. |
| `link <project-id>` | Attaches a project to this channel. Only in a channel no project has yet; in one that is already serving a project, the desk just says which. |
| `git status` · `git log` · `git diff` · `branches` | Answered at once, straight from the project's folder on your computer. No session is started. |
| `pull` | Shows what would arrive from GitHub and asks you to confirm. It only ever fast-forwards: it will not merge, and it refuses if your copy and GitHub's have gone separate ways. |
| `push` | Shows the branch, where it is going and the commits, and asks you to confirm. See *Pushing* below. |
| `card LEO-52` | Brings up the card for a ticket that belongs to this project, so you can press Start on it. |
| `plan: <what you want>` | Turns requirements into a list of tickets for you to approve. See *From requirements to tickets* below. |
| `note: <your note>` | Only when notes are turned on. A model on your computer picks the tasks out of the note and posts each as a card to start or dismiss. Nothing starts by itself. See *Notes* below. |
| anything else | Starts a new session with that message as the request. |

Each of these is the whole message or it is not that command. `git status` is a command;
`git status of the footer work` is a request for a session.

`link` attaches a project to a channel. Make or pick the channel, invite the desk into it with
`/invite`, then post:

```
link dawn-maps
```

where `dawn-maps` is the short name the project was given. The desk confirms it in the channel
and starts serving it immediately — no restart needed. A project with no channel receives
nothing at all, which is the one thing `doctor` will nag you about until you link it.

Got the wrong channel? Post the same thing again in the right one: a project moves, and the desk
says it has. The only channel it will refuse is one another project is already using.

## Choosing the model and the effort

Every ticket card has a small menu beside **Start work**. Pick a model there before you press
Start, or leave it on *Your default* to use whatever Claude uses on your computer.

- A heavier model for hard problems, a lighter one for small jobs: lighter ones use less of
  your Claude allowance.
- To change model part-way, reply `model opus` in the thread. It applies from the next turn.
- Work you start by typing in the channel begins on your default; use `model` in its thread.

Beside the model menu is an **effort** menu: low, medium, high, extra high or maximum, or
*Default effort* to leave it to Claude. More effort means more thinking on a hard problem, and
more of your allowance and more time. Reply `effort high` in a thread to change it part-way.
Planning and handover turns always use the default.

The list is yours. Add a `models` list to the `desk` block of `projects.json` to change it:

```json
"models": [
  { "key": "default", "label": "Your default", "id": "" },
  { "key": "opus", "label": "Opus 5.5", "id": "claude-opus-5-5" }
]
```

The first entry is the one used when nothing is chosen.

## Wrapping up

`close` ends a thread and saves a record of it. `wrap` does that and consolidates the work first.

1. The session writes a **handover**: what was done, the decisions and why, what is left, and
   how to pick it up. It writes this in a turn where it can no longer change anything, so the
   handover describes exactly what was committed.
2. A card offers to **merge** the session's branch into the project's main branch, in the
   project's folder on your computer. It lists the commits. You choose *Merge and close*,
   *Close without merging*, or *Cancel*.
3. The thread is closed as usual. The handover sits at the top of the saved record and is
   passed to your own records hook.

Merging never pushes. If you want the result on GitHub, post `push` in the channel afterwards.
If the two sides conflict, the merge is abandoned, the folder is left exactly as it was, and
the thread stays open so you can decide what to do.

A project that works in its own folder has nothing to merge; `wrap` there is the handover and
the close.

## When QA fails a task

A task comes back sometimes. Say `failed` in its thread and the desk treats it as work that
still needs doing rather than work that is finished:

1. **The attempt is closed and recorded.** If the thread is still open, it goes through the
   ordinary `close` first, so the record of what was tried is saved and attached to the thread
   like any other. Say `failed` in a thread you closed yesterday and it picks up from there.
2. **The ticket goes back to the start.** In Linear it moves to the first waiting state of its
   team. In Jira it moves to the status that project names in `reopenStatus` — with none named,
   nothing moves and the thread says so, because a board other people read is never guessed at.
   A comment goes on the ticket in plain English: *QA failed on this task and it needs to be
   revisited*, with your reason if you gave one. A project with `syncStatus` off has its ticket
   left exactly as it is, and the thread says that too; so does one with requester notes turned
   off. The move and the comment happen once, so if the desk asks you to say `failed` again
   the person who raised the ticket does not see the same failure twice.
3. **The next go is a fresh attempt, not a resumed session.** A new Claude session, a new copy
   of the project cut from its base branch, on a branch of its own (`ticket/proj-12-attempt-2`).
   The branch and folder of the attempt that failed are left where they are.
4. **Nothing runs until you press Start.** A card appears in the thread with one button. The
   new session is given the ticket as it reads now, a summary of what the last attempt did and
   committed, your reason, and anything written on the ticket since the last attempt closed.

Two shortcuts: `failed: <reason>` passes the reason on to the ticket and to the next attempt,
and `failed go` (or `failed go: <reason>`) starts the fresh attempt immediately instead of
waiting for the button. `qa failed <anything you want to say>` works the same as `failed: …`.

`failed` needs a quiet thread: with a turn running it asks you to say `stop` first. It is for
threads that came from a ticket — a request you typed straight into the channel has no ticket
to send back, so post the request again instead. Your `qa-failed` hook runs if you have one.

## The project's own instructions

A desk session does not load a project's `CLAUDE.md` by itself, because it loads nothing from
the repository it works in. If the file is yours and you want sessions to work by it, say so
for that project in `projects.json`:

```json
"trustInstructions": true
```

The desk then hands the file to every session in that project, after its own rules, which the
file cannot loosen. Sessions may not edit `CLAUDE.md`, so one cannot rewrite the rules for the
next. Leave this off for a repository whose `CLAUDE.md` you did not write.

## Pushing

Sessions cannot push; that has not changed. `push` is you pushing, from Slack.

- In a project's channel, `push` means the branch that project's folder is on.
- As a reply in a session's thread, `push` means that session's own branch, and nothing else.

Either way you get a card first. It names the project, the branch, the address it is going to and
every commit. A push of the project's main branch says so in a warning, because for some
projects that is what publishes them. Nothing is sent until you press the button, and if the
branch has changed since the card was made, the push is refused and you ask again. It is never
a force push.

## From requirements to tickets

Post `plan:` followed by what you want, in the project's channel. Attach a PDF or pictures if
that is where the requirements are.

1. A planning session reads the project and your files. It cannot change anything: no edits,
   no commands.
2. It posts a numbered list of proposed tickets in the thread.
3. Reply in the thread to change the list ("drop 3", "split the second one"). It posts a new
   list; the old one's button stops working.
4. Press **Approve**. Only then are the tickets created in the project's Linear home.

The new tickets do not flood the channel with cards. When you want to work on one, post
`card` and its number, for example `card LEO-52`.

A project needs a Linear home for this (the `intake` setting), because that is where the
tickets go.

## Notes

When notes are turned on, start a message with `note:` and type the note as it comes, chatter
and all. A language model on your computer picks out the tasks, and each becomes a card in the
channel with **Start work** and **Dismiss**, quoting the words of your note it came from. A card
whose quote cannot be found in your note is marked **Unverified**. If the model cannot be
reached, takes too long or answers with something unusable, the desk says so in the note's
thread and makes no cards. Notes can also be dropped into a folder as `.txt` or `.md` files.

A note card is started like any other card, but it names no Linear or Jira ticket, so nothing
moves on a tracker and `failed` does not apply. Turning notes on, the settings and the folder are
in [notes.md](notes.md).

Typed notes only. Speaking a note from your phone, recording a long call and pulling tasks out of
it, handing work to other people, and a record of who approved what are SRP Clave:
https://thisisluke.dev/#srp-clave

## Linear follows along

When you press Start on a ticket, it moves to In Progress in Linear. When you `close` its
thread, it moves to Done. When you say `failed`, it moves back to the first waiting state of its
team. This needs a Linear key that is allowed to update issues; with a read-only key the desk
carries on working and simply leaves the ticket where it was. Turn it off for one project with
`"syncStatus": false`.

## Tickets from Jira

A project can take its tickets from Jira instead of Linear: you put a label on a ticket and its
card appears in the project's channel. Everything after the card is the same. Setting it up is
in [jira.md](jira.md).

## The control channel

One extra channel manages the desk itself. It never starts work. Make a channel, invite the
desk, and post `link desk` in it. Only an owner of the desk is answered there.

| You type | What happens |
|---|---|
| `projects` | Every project, its channel, where its tickets come from and whether it is running. |
| `new project Garden Planner` | Shows exactly what will be created, then creates it when you confirm. |
| `new project Garden Planner https://github.com/you/garden` | The same, copying an existing GitHub repository instead of starting an empty one. |
| `help` | The list of commands. |

A new project gets: a folder with a git repository on your computer, a Linear project, a Slack
channel of its own, and an entry in `projects.json`. If the desk is set up for it, a private
GitHub repository too. If one step cannot be done (say the Slack app may not create channels),
the rest still happens and the answer says precisely what exists and what to do by hand.

Attach a requirements file to the `new project` message and planning starts in the new
project's channel as soon as it exists.

This needs a `desk` block in `projects.json`:

```json
"desk": {
  "newProjectRoot": "/home/you/projects",
  "worktreeBase": "/home/you/projects/desk-worktrees",
  "linearTeamKey": "LEO",
  "github": { "owner": "your-github-name", "create": true }
}
```

To create channels itself, the Slack app also needs the `channels:manage` permission.

## Your own records (hooks)

If you keep your own log of work, the desk can tell it what happened. Put executable files
named `project-created`, `tickets-created`, `session-started`, `session-closed` or `qa-failed`
in a folder
and name the folder as `hooksDir` in the `desk` block. Each receives the details as JSON on its
standard input. A hook must be your own file and writable by nobody else, or it is not run. A
hook that fails never stops the work; the desk tells you in the thread that your records may
have missed it.

## When a session says it was refused

A session that reports "I couldn't, because of permissions" is usually right to stop: Linear,
downloads and your own records are closed to it on purpose. If it keeps needing the same thing,
give that project a tool for it rather than doing the job by hand each time.
[session-tools.md](session-tools.md) is the how-to; it takes about ten minutes.

## Reading the live system

No session may run `aws`. One kind of work makes that the wrong answer: a ticket about something
going wrong in a test or live environment cannot be looked into from the repository alone.

A project can be given an AWS profile of its own, and then its sessions may run `aws` and read
whatever helps them understand what is really happening. Everything that deploys or changes
infrastructure stays refused — `cdk`, CloudFormation, Terraform, editing a deployed function,
and swapping the profile for another one — and deploys remain the ship button's job.

Give it a read-only role. The permission list cannot tell a read from a write, so what a session
can really do is decided by the role behind the profile; `doctor` asks AWS which role that is
and fails a project that calls itself read-only while its role can write. A project can also be
given an admin profile, and then `doctor` says out loud, every run, that its sessions hold
credentials that can change things.

[cloud-access.md](cloud-access.md) is the how-to: one role, four lines in `projects.json`, and
`doctor` to confirm it.

## What the requester sees

A requester never needs to look at Slack. They watch their own ticket in Linear, where the desk
leaves plain comments:

- when work starts, a comment saying it has been picked up and is running on someone's own
  computer. It names nobody: the desk asks Slack for no permission to read people's names;
- when the thread is closed, a comment saying what was done: the commits, the branch they are
  on, and the last thing the session reported;
- when you press **Dismiss**, or close a card nobody started, one line saying it was not picked
  up. Without that they cannot tell a decision from a computer that is switched off;
- when you say `failed`, one line saying QA failed the task and it needs to be revisited, with
  your reason if you gave one. The ticket is back on their board, so it should say why.

That is all they get, and it is on purpose. They cannot see your Slack channel, cannot start
anything, and cannot change what runs. If you would rather a particular project said nothing
back on its tickets, that can be turned off per project.

A requester who also runs a desk of their own is both things at once: your requester, and the
approver on theirs. Nothing is shared between two desks except Slack and Linear.

## Adding another project

On the computer running the desk, in the folder you cloned it into:

```bash
node bin/ticket-desk.mjs project add
systemctl --user restart ticket-desk
```

(On a WSL machine without systemd, there is nothing to restart with `systemctl` — sign out of
Windows and back in, or stop the `node bin/ticket-desk.mjs run` window and start it again.)

It asks for the project's folder, a name, how it should work, which permission profile to use,
its Slack channel (or nothing, and you `link` it later), and which Linear project its tickets
come from (or nothing, if you only want the Slack door).

The desk reads its list of projects when it starts, so a new project needs that restart.
Linking a project to a channel is the exception: that works from Slack while it runs.

## Each person needs their own Slack app

If two desks shared one Slack app, Slack would hand each message to only one of them, chosen
arbitrarily. Both desks would appear to work and both would silently miss work. So every person
running a desk makes their own Slack app — `node bin/ticket-desk.mjs setup` opens the page with
everything already filled in, and it is three clicks.

Give the apps different names when there is more than one in a workspace. Setup asks for one,
and it is the only thing that tells them apart when you `/invite` one into a channel.

You can both watch the same channels. What the desks do not share is who may approve: each desk
answers only to its own approvers, on its own computer.

## When something looks wrong

```bash
node bin/ticket-desk.mjs doctor
```

One line per thing that has to be true, and for anything that is not, the exact command or
click that fixes it. It contains no secrets, so it is safe to send to somebody who can help.

The three most common answers, and `doctor` names all three: the desk is not running (its line
says what to type to start it), the desk was never invited into the channel (`/invite`, and
`doctor` names the app to pick), or the computer is asleep. Requests that arrive while it is off
are not lost — they sit in Slack waiting for you.
