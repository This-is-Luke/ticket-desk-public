# How to add a "ship it" button to a project

A session commits its work and stops. This adds one button, under the session's report in
Slack, that hands those commits to a script of your own: push them, open a pull request, deploy
to a test environment, whatever "shipping" means for that project. If your script fails, the
failure goes back to the session to put right.

The session still never pushes or deploys. You press the button; your script does the rest.

## How it behaves

1. **The session ends every report with a verdict:** `Ship: ready`, or `Ship: not ready` and why.
   It is told to say ready only when the work is committed and its tests were run and passed.
2. **When the verdict is ready and there are commits, a card appears in the thread** under the
   report. It lists each repository, its branch, and the commits a press would ship.
3. **You press the button.** The desk checks nothing has changed since the card was made, then
   runs your script. Its output is shown in the thread as it runs, and every five minutes a
   line says it is still going and what it last did, so a long quiet wait never looks like a
   dead one. Print a line at each step of your script, and the heartbeat can say which step.
4. **If the script succeeds,** the thread says so. For a Jira project the ticket can be moved to
   a status you name, and a note your script wrote can be posted on it.
5. **If the script fails,** its output is handed back to the session with the instruction to
   work out why and fix it if the cause is in its change. When it reports ready again, a new
   card appears. This happens at most `feedbackRounds` times in a row; your own reply in the
   thread starts the count again.

A card is good for exactly the commits it lists. A press after anything has changed ships
nothing and says so.

## Steps

### 1. Write the script

One executable file, kept outside every repository and anywhere a session works. For example
`~/.config/ticket-desk/ship/my-project`.

It is started with no arguments. One line of JSON arrives on its standard input:

```json
{
  "project": { "id": "shop", "name": "Shop", "baseBranch": "main" },
  "ticket": { "identifier": "ABC-12", "issueId": "10412" },
  "variant": null,
  "targets": [
    { "name": "api", "repoDir": "/home/you/code/shop/api", "branch": "ticket/abc-12",
      "base": "origin/main", "sha": "3f2c…40 characters" }
  ]
}
```

`targets` is every repository the session committed in, and `sha` is the exact commit to ship.
Ship that commit, not whatever the branch points at by the time you run.

`variant` is the id of the button that was pressed, when the project offers a choice of how to
ship (see `variants` below), and `null` when it does not. What each one means is up to the
script: the desk only passes it on. A script that offers a choice should refuse (exit 2) an id
it does not know rather than guess.

What the script tells the desk:

| It does this | The desk does this |
|---|---|
| Prints a line | Shows it in the thread and keeps it in the session's log |
| Exits 0 | Says it finished; moves the ticket and posts the note, if set |
| Exits 2 | Says it refused; does **not** send it back to the session. Use this when the script declines before changing anything, for a reason only you can deal with. |
| Exits anything else, or runs out of time | Shows the output and sends it back to the session |
| Prints `---ticket-note---` on a line of its own, then more lines | Posts those lines as a comment on the ticket (Jira projects), on success only |

The desk's own secrets are blanked from the script's environment. It runs as you, so your
`git` and `gh` sign-ins work.

Make it safe to run twice: a second press after a failure will run all of it again.

### 2. Lock the file down

```sh
chmod 700 ~/.config/ticket-desk/ship
chmod 700 ~/.config/ticket-desk/ship/my-project
```

The desk refuses to run a ship script that is a symlink, is not yours, is not executable, or
that anyone else can write, and the same for the folder it is in. It says which.

### 3. Tell the project

In `~/.config/ticket-desk/projects.json`, on the project:

```json
"ship": {
  "script": "/home/you/.config/ticket-desk/ship/my-project",
  "label": "Send to test",
  "timeoutMinutes": 30,
  "feedbackRounds": 2,
  "shippedStatus": "In Review"
}
```

| Setting | Meaning | Default |
|---|---|---|
| `script` | The file to run. Absolute, and not inside any folder a session writes. | required |
| `label` | The words on the button, up to 30 characters. | `Ship it` |
| `timeoutMinutes` | How long the script may run before it is stopped. | 30 |
| `feedbackRounds` | How many failures in a row go back to the session before it stays with you. 0 turns that off. | 2 |
| `shippedStatus` | The status to move the ticket to on success, by name (Jira projects). | not moved |
| `heartbeatMinutes` | While the script runs, a line in the thread this often saying it is still going and what it last did. 0 turns it off. | 5 |
| `variants` | Up to three ways of shipping, one button each, such as a quick dev deploy and a fully checked one. Each is `{ "id": "fast", "label": "Fast dev", "description": "…" }`: the id (lowercase letters, digits, dashes) goes to the script as `variant`, the label is the button, and the optional description (up to 150 characters) is shown on the card. The first is the main button. | one button named by `label` |

Restart the desk.

### 4. Try it without shipping anything

Give your script a dry-run switch of its own and run it by hand with a payload like the one
above before you ever press the button. The desk cannot test your script for you.

## Things worth knowing

- **A session that was already open** when you added the ship step has never been asked for a
  verdict. It is told the rule at the start of its next turn, so reply in its thread (for
  example "is this ready to ship?") and the card follows its answer.
- **The verdict is the session's opinion.** The button is your decision. Read the report.
- **Pressing while a turn is running** does nothing but say so; the card still works afterwards.
- **What goes on the ticket is your script's words, not the session's.** That is why a note may
  be posted even on a project where the desk's own comments are turned off.

## When it does not work

| What you see | Why | Fix |
|---|---|---|
| No card after a report | The verdict was not `Ship: ready`, or there are no commits | The report's last line says which; reply and ask |
| "did not run", naming the script | It failed one of the checks in step 2 | The message says which |
| "The work has changed since this card was made" | A commit was added after the card | Wait for the next report's card |
| "stays with you" | That many failures in a row have already gone back to the session | Read the output, reply in the thread with what to do |
| The ticket was not moved | Its workflow has no move to that status from where it is | The thread names where it can go |
