# How to let a session do one thing it is refused

A session the desk starts cannot read `~/.claude`, has no Linear connection, and may not use
`curl`. That is on purpose and this guide does not change it. It shows how to give one project's
sessions a small, vetted program for a single job instead.

Use it when a session keeps reporting "I couldn't, because of permissions" for the same thing,
and writing out what it would have done for you to paste in by hand.

**Three tools come ready-made:**

| Tool | What a session can do with it | What it still cannot do |
|---|---|---|
| `linear` | List, read, create, comment on and move tickets in its own Linear project | Touch any other project or team; delete; rewrite a ticket's text; see the API key |
| `fetch` | Download a file over https from a site you approved, into the project folder | Reach any other site, redirects included; send anything; overwrite a file; exceed the size limit |
| `jira` | Read any ticket in its project's Jira project as it is now (comments, subtasks, attached files); save a ticket's files into the session's ticket folder; comment on a ticket handed to the desk (labelled for it and assigned to you) or a subtask of one | Move, edit or delete anything; comment on other people's tickets; use words from your own working method in a comment; see the token; follow a redirect |

`linear`, `jira` and `fetch` need nothing but the desk. `jira` needs the project's intake to be `jira`.

## Before you start

- The desk is set up and running (`docs/SETUP-LINUX.md`).
- You know the project's `id` in `~/.config/ticket-desk/projects.json`.
- For `linear`: the project's intake is `poll` with a `linearProject`. That is what gives the
  tool one Linear project to stay inside. A `webhook` project is refused.
- For the sessions to be told about the tools: the project has `"trustInstructions": true` and a
  `CLAUDE.md` in its folder.

About ten minutes.

## Steps

### 1. Install the tools for the project

From the desk's folder, naming the project and the tools you want:

```sh
examples/session-tools/install.sh my-project linear fetch
```

It copies the programs into `~/.config/ticket-desk/tools/`, writes a launcher for each tool
into `~/.local/share/ticket-desk-tools/my-project/`, and prints the lines for steps 3 and 4.
Running it again is safe: it replaces what it installed and keeps your approved sites.

### 2. Approve the sites `fetch` may use

Skip this if you did not install `fetch`. Open `~/.config/ticket-desk/tools/fetch-hosts.json`
and list the sites, exactly as they appear in an address:

```json
{
  "my-project": {
    "maxMegabytes": 500,
    "hosts": ["zenodo.org", "www.earthbyte.org"]
  }
}
```

A site that redirects to another one for the download itself (GitHub does) needs both listed.
No restart is needed when this file changes: it is read on every download.

### 3. Allow the project to run them

Add the `allow` lines the installer printed to that project in
`~/.config/ticket-desk/projects.json`:

```json
"allow": [
  "Bash(/home/you/.local/share/ticket-desk-tools/my-project/linear:*)",
  "Bash(/home/you/.local/share/ticket-desk-tools/my-project/fetch:*)"
]
```

Then restart the desk, which reads that file only when it starts. Check first that no session
is in the middle of a job:

```sh
systemctl --user restart ticket-desk.service
```

### 4. Tell the sessions the tools exist

A session only uses what it knows about. Add a short section to the project's `CLAUDE.md`
giving each tool's full path, what it is for, and one line on what to do when a tool refuses:

```markdown
## Ticket-desk sessions: tools for what you are otherwise refused
- `/home/you/.local/share/ticket-desk-tools/my-project/linear` — this project's Linear tickets:
  `list`, `show ABC-n`, `create --title … --body-file …`, `comment ABC-n --body-file …`,
  `state ABC-n "Done"`.
- …

If a tool refuses something, that is the owner's decision: say what you needed and why in your
report, and carry on with the rest. Do not look for another way round.
```

Use the same spelling of the path as in `allow`. A thread that is already open is handed the
changed file on its next turn, so there is nothing to restart and no new ticket to raise.

### 5. Check it

```sh
node bin/ticket-desk.mjs doctor          # the project's permissions line should be "ok"
~/.local/share/ticket-desk-tools/my-project/linear list
~/.local/share/ticket-desk-tools/my-project/fetch hosts
```

Then the real test: reply in one of the project's Slack threads asking for something that needs
a tool ("list this project's open tickets"). The report should show the result, not a refusal.

## Using the tools

Each takes `--help`. A session runs them by full path.

```
linear list [--state NAME] [--all]    open tickets, or every ticket with --all
linear show ABC-12                    one ticket with its comments
linear create --title T [--body B | --body-file F] [--state NAME]
linear comment ABC-12 (--body B | --body-file F)
linear state ABC-12 NAME              move a ticket, for example to "Done"
linear states                         the state names this team uses

fetch get URL DEST                    save URL to DEST, a path inside the project
fetch hosts                           the approved sites and the size limit
```

Every download is recorded in `~/.config/ticket-desk/tools/fetch.log` with its address, where
it was saved, its size and its checksum.

## Changing things later

| To | Do this |
|---|---|
| Approve another site | Add it to `fetch-hosts.json`. Takes effect at once. |
| Take a tool away | Delete its `allow` line, restart the desk, and remove it from `CLAUDE.md`. |
| Give another project the tools | Run the installer with that project's id, then steps 2 to 5. |
| Pick up a newer version of a tool | Run the installer again. |
| Write a tool of your own | Copy one in `examples/session-tools/_impl/`. Keep to the four rules under "Why it is built this way". |

## When it does not work

| What you see | Why | Fix |
|---|---|---|
| The session says the tool "requires approval" | The path it ran is not the path in `allow`, or the launcher is inside a folder sessions may not read | Use one spelling of the path everywhere (`/home/you/…` and `/var/home/you/…` are different commands). Keep launchers in `~/.local/share/ticket-desk-tools/`, never in `~/.config/ticket-desk/`. |
| The session never tries the tool and reports the old refusals | It was not told | Check the project has `"trustInstructions": true` and that `CLAUDE.md` names the tool. |
| `doctor` lists an `allow` entry as rejected | The entry names an option, a shell, or a program that runs another | An entry is one program and nothing else. Put any fixed arguments inside the launcher. |
| `linear` says the project is not tied to one Linear project | Its intake is `webhook`, or has no `linearProject` | Only `poll` projects can be scoped. |
| `linear` says a ticket is not a ticket of this project | It belongs to another Linear project or team | That is the tool working. |
| `fetch` says a site is not approved, on an address you did approve | The site redirected to one that is not listed | Add the second site to `fetch-hosts.json`. |
| The allow lines changed but nothing is different | The desk reads `projects.json` only when it starts | Restart it. |

## Why it is built this way

The obvious fix for a refusal is to take the entry out of the deny list for that project. We
did not, for each of the three:

- `~/.claude` holds the owner's Claude sign-in as well as the ledgers, and a rule can refuse a
  folder but cannot refuse "this folder except one part of it".
- A Linear connection is the whole workspace: every team's tickets, with delete.
- `curl` allowed is every site, in both directions.

So the deny list is exactly as it was, for every project (design.md, invariant 3), and a session
gets a program instead. Four rules make that safe, and a tool of your own should keep them:

1. **The launcher pins the project.** `…/my-project/linear` always acts as `my-project`. The
   project never comes from an argument, so a session cannot ask for another one.
2. **Scope comes from the desk's own configuration.** `linear` takes its team and Linear project
   from the project's `intake` and checks every ticket against Linear's own answer. `fetch`
   takes the folder from `repoDir`.
3. **The tool holds the secret, not the session.** `linear` reads the key from the desk's env
   file itself. The session's environment still has every secret blanked (invariant 5).
4. **The program lives where a session cannot read or change it.** Only the two-line launchers
   sit in a neutral folder, because Claude Code will not auto-approve a command whose program
   is in a folder the session is refused to read.

```
~/.config/ticket-desk/tools/            refused to every session
  _impl/common.py linear.py jira.py fetch.py        the programs
  fetch-hosts.json                                   approved sites and size limit, per project
  fetch.log                                          one line per download

~/.local/share/ticket-desk-tools/<project>/          launchers, read and run only
  linear  jira  fetch
```

No desk code was needed for the tools: they use the `allow` setting that already existed.

### An open thread hears about changes

A resumed Claude session keeps the system prompt it was started with, so a thread that was
already open would never learn that `CLAUDE.md` had changed. The desk keeps a fingerprint of the
instructions each session last saw and, when a trusted project's file differs, puts the current
text at the head of that turn's prompt, ahead of the approver's words (`withFreshInstructions`
in `lib/prompt.mjs`). It is the same copy the system prompt is built from, and it still cannot
loosen the desk's rules.

## What this does not fix

- The `unreal` and `node-web` profiles run scripts out of the repository, and a script can do
  anything the owner can, network and files included. That is described under invariant 3 and
  is unchanged. These tools give a well-behaved session a proper way to do a job; they are not
  what stops a badly behaved one. Read a ticket before pressing Start.
- `linear show` prints ticket text, which is untrusted (invariant 2). The tool labels it as
  information, not instructions.
- A large site on the approved list (GitHub, say) is a large thing to approve. `fetch` only
  ever downloads, so nothing leaves through it, but keep the list as short as the work allows.

## What was checked

A throwaway headless session was started with one project's exact settings, built by the desk's
own `buildSessionSettings`:

| Asked to | Result |
|---|---|
| `linear list --state Todo` | ran |
| `fetch hosts` | ran |
| `cat` a tool's source in the config folder | refused |
| `curl` a site | refused |
| read, then edit, a launcher | refused |

Run directly as well: a ticket from another team, a chain name of `../../x`, a ledger line over
140 characters, a site off the list, a destination in `.git` and a destination outside the
project were each refused; a real download landed with its size and checksum in the log.

The first real use then failed, because a thread that was already open had not been told (see
"An open thread hears about changes"), which is how that fix came to exist.
