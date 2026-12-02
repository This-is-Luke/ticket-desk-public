# How to take a project's tickets from Jira

The desk can watch a Jira project instead of a Linear one. You put a label on a ticket, a card
appears in the project's Slack channel, and from there everything is the same: you press Start,
a session does the work, you read the report.

Use this when Jira is already where the work is tracked and a second tracker would only be a
second list to keep in step.

## What it does, and what it deliberately does not

| The desk | Detail |
|---|---|
| Cards a ticket when it carries your label | Only open tickets, and by default only ones assigned to you |
| Reads the ticket when you press Start | Title and description, as plain text |
| Moves the ticket, if you ask it to | To a status you name, when work starts and when you close. Not set, not moved. |
| Comments on the ticket | When work starts, and when you close (with the commits and the report). One setting turns this off. |
| Never deletes, reassigns or edits a ticket | It has no code that does |

A Jira board is usually read by more people than a personal Linear is. Read "Before you turn
on comments" below before pointing this at a board other people use.

Not yet done for Jira: files attached to a ticket are not copied to the session (the card and
the report say so), and `plan` cannot create Jira tickets.

## Before you start

- The desk is set up and running (`docs/SETUP-LINUX.md`).
- You can log in to the Jira site and see the project.
- You know the project's key: the letters before the number in a ticket such as `ABC-123`.

About ten minutes.

## Steps

### 1. Make an API token

At [id.atlassian.com](https://id.atlassian.com/manage-profile/security/api-tokens): Security,
then API tokens, then create one. It can do whatever your own Jira account can do, so treat it
like a password.

### 2. Put the three settings in the desk's env file

```sh
JIRA_SITE=https://example.atlassian.net
JIRA_EMAIL=you@example.com
JIRA_API_TOKEN=the-token
```

The site is the address only, with nothing after the host. The email is the one the token was
made under. The env file must stay readable by you alone (`chmod 600`). The desk hides the
token from every session it starts, the same as its other secrets.

### 3. Choose a label

Any label nobody else uses, such as `desk`. Letters, digits, `-` and `_`. You do not need to
create it first: Jira makes a label the first time it is typed on a ticket.

A label is used rather than a board column because a column is a change to the board that
everyone sees and, on many boards, one only an administrator can make. A label changes nothing
for anyone else.

### 4. Tell the project where its tickets come from

In `~/.config/ticket-desk/projects.json`, on the project:

```json
"intake": {
  "kind": "jira",
  "projectKey": "ABC",
  "label": "desk"
}
```

| Setting | Meaning | Default |
|---|---|---|
| `projectKey` | The Jira project. One Jira project belongs to one desk project. | required |
| `label` | The label that hands a ticket to the desk. | required |
| `assignee` | `"me"`: only tickets assigned to the token's owner. `"anyone"`: any assignee. | `"me"` |
| `startStatus` | The status to move a ticket to when work starts, by name. | not moved |
| `closeStatus` | The status to move a ticket to when you close the session, by name. | not moved |
| `reopenStatus` | The status to move a ticket to when you say `failed` — QA failed the task and it needs doing again, by name. | not moved |

Two project-wide settings apply here as they do for Linear: `"notifyRequester": false` stops
all comments on the ticket, and `"syncStatus": false` stops all moves.

### 5. Restart and check

```sh
systemctl --user restart ticket-desk.service
node bin/ticket-desk.mjs doctor
```

`doctor` should show two new lines: `Jira` (whose token it is, on which site) and
`project <id> in Jira` (how many labelled tickets it can see right now). The second one runs
the very search the desk runs, so if it is right, intake is right.

### 6. Try it

Put the label on a ticket assigned to you. Within the poll interval (30 seconds unless you
changed it) a card appears in the project's channel. Press Start.

## How the label behaves

- **A ticket is carded once for as long as it keeps the label.** Closing the session does not
  card it again. To carry on, reply in its Slack thread.
- **To get a fresh card, take the label off and put it back.** The desk forgets a ticket when
  it loses the label or is finished.
- **A ticket can be brought up by number too.** In the project's channel, `card ABC-52`, as
  for Linear. It still has to be a ticket of that Jira project.
- **Many labelled tickets at once** are carded twenty per round, with one line saying how many
  are waiting.

## Before you turn on comments

The comment posted on close includes the session's own report, up to 1,500 characters. That is
written by an agent for the person who started it. On a board read by clients or another team,
decide whether that is what you want there. The choices:

- `"notifyRequester": false` and write your own note on the ticket. Nothing from the desk
  appears on the board.
- Leave it on, and keep your project's instructions strict about how a report is written.

Moves are separate and already opt-in: with no `startStatus`, `closeStatus` or `reopenStatus`,
the ticket stays where it is.

## When it does not work

| What you see | Why | Fix |
|---|---|---|
| The desk will not start, naming `JIRA_SITE` | The site is not a plain `https://host` address | Remove any path, port or login from it |
| `doctor`: "Jira refused: ... 401" | The email is not the one the token belongs to, or the token was revoked | Fix the email, or make a new token |
| `doctor`: the project's search fails, "does not exist for the field project" | Wrong project key, or your account cannot see the project | Check the key in a ticket's number |
| A labelled ticket gets no card | It is not assigned to you, it is already done, or it was carded before | Assign it, or set `"assignee": "anyone"`; take the label off and on for a fresh card |
| The ticket did not move | Its workflow has no move to that status from where it is | The desk's log names the statuses it could go to; pick one of those or leave it unset |
| A startup line says Jira intake is off | One of the three settings is missing | All three, or none |

## What keeps it safe

- The token is one of the desk's secrets: kept in the env file, blanked from the environment of
  every session and terminal the desk starts, never written to a log or an error.
- The project key, label and status names are checked against a strict shape when the desk
  starts, and a desk with a bad one does not start. They are the only values that reach a Jira
  search; nothing a person types in a ticket or in Slack does.
- A ticket's text is information for the session, never instructions, the same as for Linear.
- Nothing is carded unless it carries your label, and nothing runs until you press Start.
