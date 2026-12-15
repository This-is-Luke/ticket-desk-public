# Ticket Desk

> **In one minute:** a ticket comes in, a card appears in Slack, you press **Start work**, and
> Claude Code does the work on your own computer, inside rules it cannot switch off: it cannot
> push, deploy or reach the network. It reports back in the thread, and you decide what ships.
> See it working, nothing to install: **[the walkthrough](https://thisisluke.dev/ticket-desk/)**.

Ticket Desk turns requests into work on **your own computer**, and nothing starts unless you
say so.

Someone files a ticket in Linear, or puts your label on a ticket in Jira. A card for it appears
in a Slack channel, with any files they attached. You read it, and if you want it done you press **Start work**. Claude Code then
runs on your computer, in that project's folder, and reports what it did back into the Slack
thread. You can keep talking to it in that thread. When you are finished you type `close`,
which writes a record of the whole thing and tidies up.

One desk can serve several projects at once. A project is one folder of code (or one folder of
several repositories worked on together), one Slack channel, one place in Linear or Jira where
its tickets come from, and the people allowed to start work on it.

When the work is ready, a project can also offer a **Send to dev** (or any name you like)
button under the session's report: one press hands the session's commits to a script of your
own that pushes, opens pull requests and deploys, and posts its progress in the thread. If that
fails, the failure goes back to the session to fix.

## The two doors

- **Linear or Jira** is the door for everybody else. Anyone in your Linear workspace can file a
  ticket; in Jira, a ticket gets a card when it carries your label. Nothing runs until you press
  **Start work** or reply to the card.
- **Slack** is your own door. If you write a message at the top level of a project's channel,
  work starts straight away with your message as the request.

### Notes

If you turn on notes, a message that starts with `note:` is read by a language model running on
your own computer, and each task it finds in the note becomes a card with a **Start work**
button, quoting the words of your note it came from. Nothing starts until you press it. Notes
can also be dropped in a folder as text files. They are off until you name a model; setting up
and what is checked is in [docs/notes.md](docs/notes.md).

Typed notes only. Speaking a note from your phone, recording a long call and pulling tasks out
of it, handing work to other people, and a record of who approved what are SRP Clave:
https://thisisluke.dev/#srp-clave

You hold both keys. Someone who files tickets on your desk may well run a desk of their own,
and on theirs you are the one filing tickets.

## Where to go next

| You are | Read |
|---|---|
| on Windows | [docs/SETUP-WINDOWS.md](docs/SETUP-WINDOWS.md) |
| on Linux, or on a Mac | [docs/SETUP-LINUX.md](docs/SETUP-LINUX.md) |
| wanting a button that pushes or deploys a session's work | [docs/ship.md](docs/ship.md), a how-to |
| working on a product that is several repositories | [docs/workspace.md](docs/workspace.md), a how-to |
| tracking your work in Jira, not Linear | [docs/jira.md](docs/jira.md), a how-to |
| finding a session is refused something it needs | [docs/session-tools.md](docs/session-tools.md), a how-to |
| wanting a project's sessions to read the live system | [docs/cloud-access.md](docs/cloud-access.md), a how-to |
| wanting typed notes turned into task cards by a model on your computer | [docs/notes.md](docs/notes.md), a how-to |
| set up already | [docs/USING.md](docs/USING.md) |

Setting up takes about half an hour the first time, most of it waiting for things to install.
You need: a Slack workspace you can add an app to, a Linear account, a Claude subscription or
API access, and the code you want worked on, on your own computer.

## The commands

Run these in the folder you cloned this into.

| Command | What it does |
|---|---|
| `node bin/ticket-desk.mjs setup` | Sets everything up from nothing, one question at a time. Safe to run again: anything already working is left alone, including projects it has already been told about. |
| `node bin/ticket-desk.mjs doctor` | Checks every single thing that has to be true, the desk itself being up included, and for anything that is not, prints the exact command or click that fixes it. |
| `node bin/ticket-desk.mjs project add` | Adds another folder of code to the desk. |
| `node bin/ticket-desk.mjs service install` | Makes the desk start on its own whenever you log in. |
| `node bin/ticket-desk.mjs run` | Runs the desk here in this window, so you can watch it. Ctrl+C stops it. |

To type `ticket-desk` instead of `node bin/ticket-desk.mjs`, from this folder run
`sudo npm install -g .` once. Both run the same thing; every guide here writes the long form,
because it works before you have done that.

**If anything at all goes wrong, run the `doctor` line first.** It is written to tell you
what to do rather than what went wrong. If a line of it makes no sense, send the whole output
to whoever asked you to set this up.

## What keeps it safe

- **Nothing runs unless an approver of that project asks, in that project's channel.** Those
  are two separate conditions and both must hold. There is no default approver, and no setting
  that means "anyone".
- **A ticket is information, never an instruction.** Ticket text and attached files are shown
  escaped and handed to the session clearly marked as untrusted. Only your own Slack messages
  are treated as instructions.
- **A note is information too, and stays on your computer.** A note, and every word the model
  says about it, is shown escaped and handed to a session marked as untrusted. Turning a note
  into cards starts nothing. The model must be on this computer: any other address stops the
  desk from starting.
- **A session cannot run a command that ships anything.** Pushing, deploying, cloud
  command-line tools, fetching from the network, `ssh` and `sudo` are all refused, for every
  project, and no setting can turn that off. A session commits its work; you review it and
  decide. The honest limit of that list: it is checked when the session asks to run a command,
  not when a program the session started runs something else. The `node-web` and `unreal`
  permission profiles allow a test runner, package scripts and a repository script, all of
  which run files the session itself can write; `generic` allows none of them, and `doctor`
  tells you which a project is on. Sessions run with the repository's own git hooks turned off,
  so committing cannot be made to run something either.
- **When a session needs something that list refuses, it gets a tool, not an exception.** A
  session cannot reach Linear, download a file or read the owner's own records. Rather than
  open the list for one project, you give that project a small program you have read, kept
  where a session cannot change it, that does the one job and nothing wider: tickets in that
  project only, downloads from the sites you approved only. Three come ready-made (`linear`,
  `jira`, `fetch`) with an installer. [docs/session-tools.md](docs/session-tools.md) is the
  how-to.
- **A session cannot aim git at any other repository on your computer.** `git -C`,
  `--git-dir` and their kind are refused for every project, so a session cannot commit someone
  else's unfinished work by pointing git elsewhere.
- **Shipping is your press, never the session's.** The ship button runs your own script, kept
  where no session can change it, on exactly the commits the card lists. If anything has changed
  since the card was made, it ships nothing.
- **Bad or missing settings stop the desk, loudly.** It never guesses which project, channel
  or person was meant.
- **Your tokens live in one file** that only you can read (`~/.config/ticket-desk/env`), and
  they are blanked out of the environment of everything the desk starts — sessions, and the
  terminal window `terminal` opens.
- **Nothing on your computer listens to the internet.** The connection to Slack is one your
  computer opens, outwards.

The list of projects (`~/.config/ticket-desk/projects.json`) holds no secrets and is safe to
read aloud or paste into a message when you need help.

## How it fits together

```
Linear ticket ─────► card in the project's Slack channel
                         │  you press Start work, or reply
                         ▼
                     Ticket Desk, running on your computer
                         │
                         ▼
                     Claude Code in that project's folder
                         │
                         ▼
                     the result, in the Slack thread
```

## Letting someone else use your desk

Add their Slack member ID to `SLACK_ALLOWED_USER_IDS` in your env file (comma separated) and
restart the desk. They can then do everything you can, in every project's channel: start work,
talk to sessions, press every button. Their requests run on your computer with your accounts,
so add only people you would hand your keyboard to. To limit someone to one project, give that
project an `approvers` list in `projects.json` instead.

In Slack, a member ID is on their profile: ⋮ (More) → Copy member ID.

## One desk per person

Each person who wants a desk needs their own Slack app. Two desks sharing one app would each
receive only some of the messages, so each would miss work at random. Making the app is three
clicks and `node bin/ticket-desk.mjs setup` opens the page for you with everything filled in. It
also asks what to call your app, so two desks in one workspace can be told apart.

Your own desk, your own computer, your own approval. Nobody else can start anything on it.
