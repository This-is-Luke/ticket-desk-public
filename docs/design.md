# Ticket desk — design contract

This is the contract every change in this repo is built against. If the code and this file
disagree, one of them is a bug: fix it, do not work around it.

## What it is

A daemon that runs on one person's computer. Requests reach it through two doors, and that
person holds both keys:

- **Linear** — anyone in the Linear workspace files a ticket in a served Linear project. It
  shows up as a card in that project's Slack channel, with any attached files copied into the
  card's thread. Nothing runs until the approver presses **Start work** or replies.
- **Slack** — a top-level message from the approver in a project's channel starts a session
  straight away.

A session is Claude Code running headless on that computer, in that project's repository,
reporting back into the Slack thread. `close` writes a record and ends it.

One daemon serves **many projects**. Each project is one repository, one Slack channel, one
Linear source and one set of approvers. Two people each run their own daemon with their own
Slack app; a requester for one desk can be the approver of another.

## Invariants (never negotiable)

1. **Nothing runs unless an approver of that project asks, in that project's channel.** The
   check is `user ∈ approvers(project) AND channel == project.channelId`. A project's
   approvers are `project.approvers` when present and non-empty, otherwise the global
   `SLACK_ALLOWED_USER_IDS`. There is no default approver and no wildcard.
2. **Ticket text and ticket attachments are untrusted data, never instructions.** They are
   escaped wherever shown and fenced in the prompt. Only an approver's own Slack words are
   instructions.
3. **A session cannot ship by running a denied command.** The deny list (push, deploy, cloud
   CLIs, network fetchers, ssh, sudo, secrets) is one shared constant applied to every profile.
   No project setting, profile or config value can remove an entry from it, and a project's own
   `allow` entry may not name a program that runs another one (`env`, `sh`, `xargs`, an
   interpreter) or pin an option, because such an entry reaches a denied command in one step
   without being one.
   **What the list does not cover, stated plainly:** it is matched against the Bash tool call,
   not against a child process started from inside a file the session wrote. The `node-web` and
   `unreal` profiles allow a test runner, package scripts and a repository script, all of which
   run files the session itself may edit, so on those profiles this invariant rests on the
   session's conduct as well as on the list. `doctor` says which profile a project is on and
   whether it is one of those two.
   `generic` allows no such command — with one hole closed to make that true: `git commit` is
   allowed on every profile, and for a project worked on in place the hooks folder sits inside
   the folder the session edits, so every session runs with repository git hooks turned off
   (`core.hooksPath` pointed at nothing, in `withoutSecrets`). A project that relies on a
   pre-commit hook does not get it. Holding the line for a profile that runs repository code
   would mean putting the boundary somewhere the list cannot reach — no network egress and no
   credentials reachable from the session's process tree — which this desk does not yet do.
   **One deliberate exception:** the window `terminal` opens is the approver's own interactive
   Claude, with their own permissions and no deny list, because its whole purpose is taking over
   by hand. It still carries that ticket's conversation, so the reply in Slack says so and tells
   them to read what it proposes before agreeing. The desk's own secrets stay out of it
   (invariant 5).
   **git aimed elsewhere is on the list.** "May commit" is matched on the subcommand wherever
   git is pointed, so `git -C <another repository> commit -a`, and `--git-dir=`, committed that
   repository's unfinished work without editing a file. Found by probing a real session. The
   list refuses git with `-C`, `-c`, `--git-dir` or `--work-tree` anywhere in the command, for
   every project. A session runs git from inside its own folder.
   **Narrow permissions without removing an entry:** when a project's sessions need something
   the list refuses (the owner's ledger, Linear, a download), the owner gives them a small
   vetted program for that one job through the project's `allow`, rather than opening the list.
   See `docs/session-tools.md`.
   **One named entry may be narrowed, by one named setting.** A project with an `aws` block
   (see Configuration) has the blanket `Bash(aws:*)` lifted and nothing else: every entry that
   deploys or changes infrastructure as code stays, at both access levels, and the entries that
   refuse a `--profile` or `--region` on an `aws` command line mean the session cannot leave the
   identity it was given. It is a replacement, not a removal — one broad refusal for a longer
   list of exact ones — and it is the only narrowing of this list anywhere in the desk.
   It is also, stated plainly, the weakest thing on this list: a permission rule cannot tell
   `aws s3 ls` from `aws s3 rm`, so for a project marked `read-only` the real boundary is the AWS
   role the profile assumes, and the deny entries are defence in depth behind it. That is why
   `doctor` asks AWS which role it is and **fails** a project whose role does not agree with
   what `projects.json` claims, and why an `admin` project is reported every run as holding
   credentials that can change a live system. `lib/cloud.mjs` and `docs/cloud-access.md`.
4. **Missing or malformed configuration fails closed and loud.** The daemon refuses to start;
   it never guesses a project, channel or approver.
5. **Secrets stay in the env file** (mode 600). `projects.json` holds no secrets and is safe
   to read aloud. Everything the desk starts — a session, and the terminal window `terminal`
   opens — is launched with every secret the env file holds blanked from its environment, from
   the one list `SECRET_ENV_KEYS` in `lib/config.mjs`. No exceptions: a new secret added to
   that list is blanked everywhere by being on it.
   **A session inherits no AWS credentials either.** The desk is started from the owner's own
   shell, which may hold their own credentials, so every name on `AWS_ENV_KEYS`
   (`lib/cloud.mjs`) is **removed** — not blanked, since an empty profile name is not the same
   thing as none — from a session's environment, whether or not its project has cloud access.
   That list is every *source* of credentials, not only the static key pair: the session token
   under both its names, the profile names, the container credential endpoint and its token, the
   web identity role and token file, and the two file names that point the CLI and every SDK at
   a credentials file of someone else's choosing.
   A project with cloud access then has its own `AWS_PROFILE` (and `AWS_REGION`, when it names
   one) put in, so the session can only be whoever that profile is. The desk asks its own
   questions of AWS in the same stripped environment, so what it checks is what the session gets.
6. **The record is written before anything is cleared** on `close`.
7. **Self-healing bottoms out at a deterministic check.** No agent supervises another.
8. **WindowShop keeps working unchanged.** With no `projects.json`, the legacy env variables
   describe exactly one project and behaviour is what it was before this repo existed.

### Notes

A third way in, off unless `TICKET_NOTES_MODEL` is set. `note: …` from an approver at the top
of a project's channel (or a file in that project's notes folder) goes to a model on this
computer, which answers with `{ items: [{ title, brief, evidence }] }` against a JSON schema.
The reply is checked here, not trusted: off-shape refuses the whole note, more than the limit is
cut and said, and `evidence` is shown as a quotation only when those words are in the note.
Each item is recorded in the store (`NOTE-n`) and posted as a card whose buttons carry only that
identifier; Start reads the desk's own record, never the card. Carding starts nothing
(invariant 1). The note and the reply are untrusted (invariant 2): escaped on the card, fenced
as `<untrusted-note>` in the first prompt. A note session is `direct`: no tracker is read,
moved or written on. Every failure is a reply in Slack saying the note was not carded and why.

## Layout

```
daemon.mjs                 wiring only: Slack socket -> router -> handlers
bin/ticket-desk.mjs        CLI: setup | doctor | project add | service install | run
lib/projects.mjs           project registry: load, validate, resolve, link          (A1)
lib/config.mjs             env config; builds the registry                           (A1)
lib/router.mjs             pure routing of Slack events                              (A1)
lib/store.mjs              sessions, counters, intake cursors on disk                (A1)
lib/sessions.mjs           a thread's project, in-place holding, report cut, reopening  (integrator)
lib/intake-linear.mjs      poll intake: new Linear tickets -> cards                  (A2)
lib/card.mjs               the ticket card (blocks + metadata)                       (A2)
lib/notes.mjs              notes: settings, local model call, reply check, note cards, carding flow
lib/intake-notes.mjs       the notes folder: dropped files -> notes
lib/linear.mjs             Linear GraphQL: ticket, new issues, comment               (A2)
lib/outcome.mjs            what the requester is told on their ticket                (A2)
lib/profile.mjs            session permission profiles                               (A3)
lib/cloud.mjs              one project's AWS access: env, identity, freshness        (A3)
lib/claude-runner.mjs      builds and runs the headless Claude process               (A3)
lib/prompt.mjs             prompts and session rules                                 (A3)
lib/ticket-context.mjs     a ticket's comments, subtasks and parent, from either tracker
lib/worktree.mjs           worktree and in-place session workspaces                  (A3)
lib/platform.mjs           OS differences: terminal window, service, process list    (A3)
lib/terminals.mjs          finding and closing a session's own windows               (A3)
lib/setup.mjs, lib/doctor.mjs   the wizard and the health check                      (A4)
setup/                     Slack manifest, env example, service templates            (A4)
docs/                      README-level guides, including SETUP-WINDOWS.md           (A4)
lib/attachments.mjs, lib/linear-attachments.mjs, lib/archive.mjs, lib/heartbeat.mjs,
lib/slack.mjs, lib/format.mjs, lib/release.mjs      unchanged unless a contract below says so
test/*.test.mjs            node --test; one file per module
```

Letters mark the owner in the build-out. An owner may read anything and may only write its own
files and its own new test files. `daemon.mjs` is written only by the integrator.

## Configuration

### Env file (secrets and machine settings)

Existing variables keep their meaning. New or changed:

| Variable | Meaning |
|---|---|
| `TICKET_PROJECTS_FILE` | Path to `projects.json`. Default `~/.config/ticket-desk/projects.json`. |
| `TICKET_STATE_DIR` | Default `~/.local/state/ticket-desk` when there is a projects file. A legacy desk (no projects file) keeps `~/.local/state/windowshop-ticket-desk`, because moving it would orphan its open sessions and its archive (invariant 8). |
| `TICKET_POLL_SECONDS` | Poll interval for `poll` intake. Default 30, minimum 10. |
| `TICKET_ATTACHMENT_DAY_MAX_MB` | Most one project's tickets may copy onto this computer in a day, across every ticket. Default 500. A card's files are fetched with nobody acting, and the Linear door is open to the whole workspace. |
| `TICKET_NOTES_MODEL` | Optional. Names a model on a local Ollama-compatible server and turns notes on (`lib/notes.mjs`, `docs/notes.md`). Unset, notes are off and `note:` is an ordinary message. |
| `TICKET_NOTES_URL` | Default `http://127.0.0.1:11434`. Must be loopback (`127.0.0.1`, `::1`, `localhost`); anything else is refused at load (invariant 4). |
| `TICKET_NOTES_MAX_CHARS`, `TICKET_NOTES_MAX_ITEMS`, `TICKET_NOTES_TIMEOUT_SECONDS` | Defaults 4000, 5 and 120. The first two are capped at 20000 and 20. |
| `TICKET_NOTES_DIR` | Optional absolute path. `.txt` and `.md` files in `<dir>/<project-id>/` are read as notes for that project. Any notes setting without `TICKET_NOTES_MODEL` is refused. |
| `SLACK_CHANNEL_ID`, `TICKET_REPO_DIR`, `TICKET_WORKTREE_ROOT`, `TICKET_BASE_BRANCH` | Legacy. Required only when there is no projects file; then they define the single project `default`. |

### `projects.json`

```json
{
  "projects": [
    {
      "id": "windowshop",
      "name": "WindowShop",
      "channelId": "C0123ABCD",
      "repoDir": "/abs/path/to/repo",
      "mode": "worktree",
      "worktreeRoot": "/abs/path/to/worktrees",
      "baseBranch": "main",
      "intake": { "kind": "webhook", "teamKeys": ["WS"] },
      "profile": "node-web",
      "release": true
    },
    {
      "id": "dawn-maps",
      "name": "Dawn Maps",
      "channelId": null,
      "repoDir": "/abs/path/to/dawn-maps",
      "mode": "in-place",
      "intake": { "kind": "poll", "teamKey": "LEO", "linearProject": "Dawn Maps" },
      "profile": "unreal",
      "mcpConfig": "/home/you/.config/ticket-desk/dawn-maps.mcp.json",
      "mcpAllow": ["unreal"],
      "allow": ["Bash(make shaders)"],
      "approvers": ["U0123"],
      "notifyRequester": true
    }
  ]
}
```

Validation (`validateProjects`), every failure a thrown `Error` naming the project and field:

- `id`: `^[a-z][a-z0-9-]{0,30}$`, unique. `name`: non-empty string.
- `channelId`: `^[CG][A-Z0-9]{6,}$` or `null`. Non-null values are unique. `null` means
  **unlinked**: the project is loaded but receives nothing until linked.
- `repoDir`: absolute path. (Existence is checked by `doctor`, not at load, so a missing
  external drive does not stop the other projects.)
- `mode`: `"worktree"` (default) or `"in-place"`. `worktree` requires an absolute
  `worktreeRoot`; `baseBranch` defaults to `main`. `in-place` forbids `worktreeRoot`.
- `intake.kind`: `"webhook"` (needs non-empty `teamKeys`, each `^[A-Z][A-Z0-9]{0,9}$`),
  `"poll"` (needs `teamKey`, same pattern, and a non-empty `linearProject`) or `"none"`
  (Slack door only). Default `{ "kind": "none" }`. Two projects may not claim the same
  webhook team key, nor the same `teamKey` + `linearProject` pair.
- `profile`: one of the names exported by `lib/profile.mjs`. Default `"generic"`.
- `allow`: optional array of strings, each `^(Bash|Read|Edit|Write)\(.+\)$`. Additive only, and
  a `Bash(...)` entry must be a program and plain words: no shell punctuation, no option pinned
  in advance, and not a program that runs another one. Anything else, and anything a deny
  pattern covers, is dropped into `rejected` for `doctor` to shout about. The shipped profiles
  are not held to that shape — they are constants in this repo, not configuration.
- `mcpConfig`: optional path, relative to `repoDir` or absolute. A relative path must stay
  inside `repoDir`, and for `mode: "in-place"` the file must be **outside** `repoDir`
  altogether: an MCP server is a child process the deny list never sees, and a session that can
  edit its own config would be choosing what the next session may run. `mcpAllow`: optional
  array of server names `^[a-z0-9_-]+$`; requires `mcpConfig`.
- `aws`: optional object, the project's cloud access. Absent, the project behaves exactly as it
  did before this existed: `Bash(aws:*)` is refused and no session is given a profile.
  `profile` (required) `^[a-z0-9][a-z0-9-]{0,63}$`, a profile in the owner's own AWS
  configuration; `access` (required) `"read-only"` or `"admin"`; `region` optional,
  `^[a-z]{2}(?:-[a-z]+){1,2}-[0-9]$`; `required` optional boolean, default false. Unknown keys
  are an error. `access` is not a permission the desk grants — the AWS role decides that — it is
  the owner saying which kind of profile this is, so `doctor` can check the two agree and the
  session can be told the truth about what it holds.
- `approvers`: optional array of Slack user ids `^[UW][A-Z0-9]{6,}$`.
- `release`: optional boolean, default false. Enables the deploy promote/rollback buttons.
- `notifyRequester`: optional boolean, default true.
- Unknown keys are an error (a typo must not silently disable a safeguard), inside `intake` as
  well as on the project itself: a mistyped `teamkeys` must not quietly change what intake does.
- An empty `projects` array is an error. A desk that serves nobody is a configuration fault,
  not a quiet no-op.

## Module contracts

### `lib/projects.mjs` (A1)

```js
validateProjects(raw, { profileNames }) -> Project[]          // throws on any violation
loadProjects({ file, legacyEnv, profileNames, fsImpl? }) -> Registry
// file missing  -> one project { id: 'default', name: 'WindowShop', mode: 'worktree',
//                  intake: { kind: 'webhook', teamKeys: csv(env.TICKET_TEAM_KEYS) or [] -> 'none' when empty … }
//                  built from SLACK_CHANNEL_ID / TICKET_REPO_DIR / TICKET_WORKTREE_ROOT /
//                  TICKET_BASE_BRANCH, profile 'node-web', release true, notifyRequester false }
// file present  -> validateProjects(JSON.parse(file).projects)
resolveMcpConfig(project, where?) -> absolute path | null     // throws if it may not be used

Registry = {
  all: Project[],
  byId(id) -> Project | null,
  byChannel(channelId) -> Project | null,                  // linked projects only
  forIdentifier(identifier) -> Project | null,             // webhook projects: team key = prefix before '-'
  approversOf(project, globalApprovers) -> string[],
  unlinked() -> Project[],
}
linkProject({ file, projectId, channelId }) -> { project, movedFrom: channelId|null }
// Atomic rewrite. A project that already has a channel is MOVED to this one and the channel it
// came from is returned, because `link` is typed in whichever channel you are sitting in and
// aiming it at the wrong one has to be correctable from Slack. Throws if the project is
// unknown, the channel id is malformed, the file cannot be read, or the channel already
// belongs to another project. Every throw carries `error.reason`, one of `LINK_REFUSALS`, so
// the daemon can answer with a fixed sentence: it is replying in a channel no project owns,
// where the thrown message would name other projects, their channel ids and a path on this
// computer.
```

In legacy mode `forIdentifier` returns the `default` project for every valid identifier, so
old sessions and old cards resolve. The legacy project is named `WindowShop`, because that name
reaches the session's own rules, and `notifyRequester` is false, because that desk never wrote
on a requester's Linear ticket (invariant 8).

### `lib/config.mjs` (A1)

`loadConfig(env) -> config` keeps every existing field and adds `projects: Registry`,
`pollSeconds`, `projectsFile`, `attachmentDayMaxBytes`. `config.channelId`, `repoDir`,
`worktreeRoot`, `baseBranch` remain only in legacy mode and no new code may read them.

```js
isAuthorised(config, { userId, channelId }) -> boolean
// true iff a linked project owns channelId and userId is one of its approvers
isGlobalApprover(config, userId) -> boolean
SECRET_ENV_KEYS: readonly string[]   // every env variable the desk keeps a secret in
withoutSecrets(env) -> env           // the environment anything the desk starts is given:
// every secret blanked (invariant 5), and repository git hooks turned off (invariant 3).
```

### `lib/router.mjs` (A1)

Pure. Signatures stay `routeInteraction(config, payload)` and
`routeMessage(config, event, { botId })`. Every non-`ignore` result gains `projectId`.
Additions:

- A message in a channel no linked project owns, from a global approver, whose trimmed text
  is `link <project-id>`: `{ kind: 'link', projectId, channelId, threadTs }`. Any other
  message in an unowned channel is `ignore`.
- The same text at the top level of a channel a project **does** own:
  `{ kind: 'link-taken', wanted, threadTs, projectId }`, which the daemon answers with one
  sentence. It is never a request: `link` is meant to be typed in whichever channel you are in,
  so aiming it at the wrong one is ordinary, and starting a session whose instruction is the
  words "link dawn-maps" is not what anybody meant by it. In a thread it is still conversation.
- `card` results come only from this app's own top-level posts in a linked project's channel.
- Deploy buttons (`deploy_promote`, `deploy_rollback`) route to `promote` only when the
  channel's project has `release: true`; otherwise `ignore`.
- `denied` keeps its meaning (a button press by a non-approver in a linked channel).

### `lib/store.mjs` (A1)

Existing API unchanged. Added, all persisted in the same file under `#meta`:

```js
getIntake(projectId) -> { cursor: string|null, seen: string[] }
setIntake(projectId, { cursor, seen })        // keeps at most the last 500 seen ids
inPlaceHolder(projectId) -> threadTs | null   // which OPEN session holds an in-place project
attachmentBytesOn(projectId, day) -> number   // what its tickets have copied here on `day`
addAttachmentBytes(projectId, day, bytes) -> number
openIdentifiers() -> string[]                 // every session not yet closed
```

`inPlaceHolder` counts an open session whether or not it has started. `started` is only set
after the first turn returns, so a desk stopped mid-turn would otherwise leave the checkout
unheld and let a second session commit on top of the first one's work. `close` is what gives
it back, including for a session that never ran.

Sessions gain `projectId`, `channelId`, `mode`, `startSha` (in-place), `lastReport`,
`issueId`, `requester`, `startedNotified`. A stored session without `projectId` belongs to the
legacy/default project (or, when a projects file exists, to the project `forIdentifier`
returns — asked **before** the channel the request came from, so such a thread is placed by
its own identifier and not by wherever it is being read). When the identifier settles nothing
either, the channel's project decides.

### `lib/card.mjs` (A2)

```js
buildTicketCard(ticket, { projectId, note? }) -> { text, blocks, metadata }
// ticket: { id, identifier, title, description, url, creator, priority?, attachments[] }
```

Same blocks, wording and button `action_id`s (`ticket_start`, `ticket_dismiss`) as the
WindowShop webhook card, so one handler serves both. `metadata.event_type` is
`windowshop_ticket` (kept for compatibility) and `event_payload` is
`{ id, identifier, title, url, attachments: <count>, project: <projectId> }`. `note` is one
optional extra context line. All ticket text is escaped for Slack; nothing in it can ping.

### `lib/linear.mjs` (A2)

```js
fetchTicket(apiKey, identifier) -> ticket | null            // unchanged, plus `id` and `creator`
// `null` when there is no API key, or the identifier is not one this desk recognises: that is
// a card it cannot act on, and every caller checks. It THROWS when Linear refuses the lookup
// or has no such issue, because a half-read ticket must not look like a ticket.
fetchNewIssues(apiKey, { teamKey, linearProject, since, limit = 25, fetchImpl? }) -> ticket[]
// open issues (state type not completed/canceled) of that team + project created at or after
// `since` (ISO string), oldest first. Throws on a GraphQL or HTTP error.
// The filter is `createdAt >= since`, not `>`: two tickets can share a createdAt to the
// millisecond and the cursor is one of those timestamps, so a strict `>` would filter the
// second one out of every later fetch. The ticket on the cursor comes back each round and the
// caller's seen-set drops it.
// Only `createdAt` is filtered, so a ticket moved into the project after it was created never
// becomes a card. Tickets have to be filed in the project the desk watches.
// `limit` is the page size, not the answer: Linear chooses what one page holds, so every page
// is read (up to 40 of them) before the list is sorted. More than that throws, because the
// poll cursor would otherwise step past tickets that were never in a page.
createComment(apiKey, { issueId, body, fetchImpl? }) -> void // throws on failure
```

### `lib/intake-linear.mjs` (A2)

```js
pollOnce({ project, apiKey, store, postCard, postNote?, maxCards?, now, startedAt, fetchImpl? })
// -> { posted: number }
```

- First ever poll for a project (no cursor): set the cursor a short margin before `startedAt`
  and post nothing, so a new desk is never flooded with old tickets. The margin is there
  because this computer's clock is not Linear's, and the filter is on Linear's timestamps.
  **Tickets filed before a desk was set up never become cards**: its starting line is the
  moment it first ran.
- Otherwise fetch issues created at or after the cursor, skip ids already in `seen`, and for
  each: `await postCard(buildTicketCard(ticket, { projectId, note }))`, then record it. A card
  is recorded as seen only after `postCard` resolves; a failure stops the batch and is
  rethrown, so the ticket is retried on the next poll and never lost or duplicated.
- At most `maxCards` (default 20) in one round. Nobody has to act for a card to be posted and
  its files fetched and uploaded, so a round is bounded; the rest are counted in one line
  through `postNote` and come in the following rounds, in order. The cursor only ever moves
  past a ticket that was carded, so waiting loses nothing.
- `note` is `Filed <time> while this PC was off.` when the ticket was created before
  `startedAt`.
- The cursor advances to the newest `createdAt` posted.

```js
startIntake({ projects, apiKey, store, postCardFor, postNoteFor?, pollSeconds, log, now?, fetchImpl? })
// -> { stop(), ready }    `ready` resolves after the first round, so a test need not fake timers
// one independent timer per poll project; a failing project logs once per state change
// (failing -> recovered) and never stops the others. No apiKey: logs loudly once, polls nothing.
// One round at a time per project: a round can outlast the interval (up to forty pages from
// Linear, then one Slack post per card), and two rounds on the same unmoved cursor would post
// every ticket in the batch twice. A tick that arrives while one is running is skipped.
```

### `lib/outcome.mjs` (A2)

```js
buildStartedComment({ approverName? }) -> string
buildClosedComment({ commits: string[], branch, lastReport, mode }) -> string
buildDismissedComment() -> string
buildQaFailedComment({ reason? }) -> string
notifyRequester({ apiKey, project, session, kind: 'started'|'closed'|'dismissed'|'qa-failed', details, fetchImpl? }) -> boolean
```

Posts a Linear comment on `session.issueId` when `project.notifyRequester !== false`, the
session came from a ticket and an API key exists. `lastReport` is cut to 1500 characters.
Never throws: a failed comment is logged and returns false (the work is not undone because a
courtesy note failed).

`dismissed` is said when a card is dismissed, and when a card nobody started is closed. The
ticket is the requester's only window: with nothing said there, a decision and a switched-off
computer look exactly alike. The daemon takes the issue id from the card's own metadata, since
there is no session. `started` is said once per session (`session.startedNotified`), so a first
turn that was interrupted does not announce itself again on every reply.

For `mode: 'in-place'` the commit list is worded as the range it really is — commits on that
branch since the session started — because the owner commits in that checkout too.

### `lib/profile.mjs` (A3)

```js
BASE_DENY: readonly string[]            // everything today's buildSessionSettings denies
AWS_DENY: readonly string[]             // the deploy and infrastructure entries, all inside BASE_DENY
denyFor(project) -> readonly string[]   // BASE_DENY, less `Bash(aws:*)` when the project has `aws`
PROFILE_NAMES: string[]                 // ['generic', 'node-web', 'unreal']
PROFILES_RUNNING_REPO_CODE: readonly string[]   // ['node-web', 'unreal'] — see invariant 3
profileRunsRepoCode(name) -> boolean
refuseProjectEntry(entry) -> reason | null      // why a project allow entry cannot be applied
buildSessionSettings(project) -> { permissions: { allow: string[], deny: string[] }, rejected: string[] }
```

- `generic`: git read (`status`, `diff`, `log`) and `git add` / `git commit`.
- `node-web`: `generic` plus exactly today's pnpm/node allow list.
- `unreal`: `generic` plus `Bash(scripts/editor.sh:*)` and `Bash(python3 scripts/:*)`.
- `project.allow` is appended. `project.mcpAllow` adds `mcp__<server>` for each name.
- `deny` is always `BASE_DENY` (plus the deploy-script denials) regardless of profile or
  project input. An `allow` entry that matches a deny pattern is dropped, and the function
  returns it in a third field `rejected: string[]` so `doctor` can report it. A deny pattern
  written with `~` also covers the same folder written out from `/`.
- A project's own `allow` entry is held to the shape in the Configuration section as well, so
  one wrapper entry cannot reach everything the deny list refuses: `Bash(env:*)` would
  otherwise be accepted, because `env` is not itself a denied command, and `env git push` then
  runs. `refuseProjectEntry` is the one authority on that, and `doctor` prints its reason.
- A project with `aws` gains the one allow entry `Bash(aws:*)` and has that same entry taken out
  of its deny list, which is `denyFor(project)` rather than `BASE_DENY`. `AWS_DENY` — cdk in
  every spelling, the CloudFormation and Lambda commands that deploy, terraform apply/destroy,
  sam deploy, `aws sso login`, `aws configure`, any `--profile` or `--region` on an `aws`
  command line, and the `aws` forms that write or read a **local** path (`s3 cp` / `s3 sync` /
  `s3 mv`, `s3api get-object`, `file://`, `--outfile`, `--output-file`) — stays for both access
  levels. The local-path entries are there because the role a profile assumes bounds what a
  session can do in the cloud and says nothing about where the command puts the bytes it
  downloads: `aws s3 cp s3://…  ~/.claude/settings.json` needs no cloud write permission and
  would otherwise walk round every `Write(…)` refusal in the list, including the files that
  decide what the next session runs. The allow entry is added without being weighed
  against the deny list, because it is deliberately wider than the entries that cut holes out of
  it; Claude Code refuses a command any deny rule matches whatever the allow list says, so the
  narrow entries win where they overlap. Every other allow entry is still weighed, against the
  project's own deny list.
- `BASE_DENY` is what the single-project desk denied, plus `Read(~/.config/ticket-desk/**)`:
  the env file with every token moved into that folder, and a session runs as the same person,
  so invariant 5 needs the new name refused as well as the old one.

### `lib/cloud.mjs` (A3)

One project's cloud access: the environment its sessions get, and who its profile really is.

```js
AWS_ENV_KEYS: readonly string[]    // every credential / profile / region name, removed from a session's env
awsEnv(project) -> { AWS_PROFILE?, AWS_REGION? }       // {} for a project with no `aws`
withoutAwsCredentials(env?) -> env                     // a copy with every one of those names deleted
identityArgs(profile) -> string[]  // ['sts','get-caller-identity','--profile',p,'--output','json']
roleFromArn(arn) -> string         // the role out of an assumed-role or user arn
looksReadOnly(role) -> boolean     // /read-?only|-ro\b|view-?only|security-?audit/i
loginHint(profile) -> string       // 'run: aws sso login --profile <p>'
parseIdentity(stdout) -> { arn, role, account } | null
awsIdentity({ profile, run, timeoutMs?, env? }) -> { ok, arn?, role?, account?, reason? }
cloudReadiness({ project, run, timeoutMs?, env? }) -> { needed, ok, refuse, message, role? }
cloudCheckDue(session) -> boolean   // true with no session, and for a session that has not run
```

`run` is a promisified `execFile`: it rejects on a non-zero exit. No shell, ever; the profile is
its own argument, and the registry has already held it to a strict pattern, so the two
protections are independent. Both `awsIdentity` and `cloudReadiness` are courtesy operations and
never throw: a refusal, a timeout, a missing `aws` command and output that will not parse are
all reported as not logged in, because for the work about to start they mean the same thing. The
call is made in `withoutAwsCredentials(env)`, because the AWS CLI reads credentials from the
environment ahead of a profile's own and a check answered as the owner would be answering the
wrong question.

`cloudReadiness` makes no call for a project with no `aws`. The fail-direction is the project's:
`required: true` is **fail-closed** (`refuse: true`, nothing is started, the message carries the
login line) and `required: false` is **fail-open** (`refuse: false`, one line in the thread).

`cloudCheckDue` says which turns the question belongs on, and the answer is about the turn rather
than about creating a session: a fresh attempt after a failed QA is created and stored by
`lib/qa-failed.mjs` and only then started, so the turn that runs it finds a session already on
file. A gate on session creation would never fire for that attempt — the project that is meant
to refuse to start would start, and a fail-open project would lose its warning line.

### `lib/claude-runner.mjs` (A3)

`buildClaudeArgs({ sessionId, resume, model, addDirs, direct, project })` — settings come
from `buildSessionSettings(project)`; rules from `buildSessionRules`. With
`project.mcpConfig` the args carry `--strict-mcp-config --mcp-config <absolute path>`;
without it, the empty MCP config as today. `runClaude` passes `project` through. Calls
without `project` behave exactly as before (legacy `node-web`).

### `lib/prompt.mjs` (A3)

A project with `aws` gets one sentence instead of "never touch AWS or any live system":
`read-only` is told it has read-only cloud access through the profile already in its
environment, to read whatever helps it understand the live system and never to attempt a change;
`admin` is told the profile can change things, that reading is always fine, and that nothing in
the cloud changes unless the approver asks for that exact change in the thread. Both keep "never
deploy, never push".

`buildSessionRules({ project, direct })` replaces the two constants. Text is as today with
the project's `name` in place of "WindowShop"; for `mode: 'in-place'` the worktree sentence
becomes: work in this repository as it is checked out, commit your work, never switch
branch. `SESSION_RULES` and `DIRECT_RULES` stay exported (legacy text) so existing tests hold.

**With a project, the rules and the prompts name no person**: they say "an approver of
<project>" and "the approver". One desk per person, and a requester on one desk is the approver
of another — Leon files tickets on somebody else's desk — so rules saying "Only Leon gives
instructions" beside a fenced ticket reading "Raised by: Leon" would leave invariant 2 resting
on a contradiction instead of a rule. The legacy wording, naming Leon, is kept for the call
with no project at all, which is the one desk where it was right.

`buildStartPrompt` takes an optional `context` (what `lib/ticket-context.mjs` read) and
`renderTicketContext(context, { max })` turns it into the handover sections. The sections go
**inside** the untrusted fence, defanged exactly as the description is: they are other people's
words, and the sentence that frames them stays above the fence with the session's own
instructions. The whole block is cut to `CONTEXT_MAX` (12,000 characters) with a line saying so.
A missing context, or one that could not be read, renders nothing at all, so the prompt is
word for word the one the desk has always sent.

### `lib/ticket-context.mjs`

```js
fetchTicketContext({ project, identifier, issueId, apiKey, jira, since = null,
                     want = CONTEXT_WANTS, deps = {} })
// -> { ok, reason, since, comments: [{ author, createdAt, body, onIdentifier }],
//      subtasks: [{ identifier, title, status, description, comments: [...] }],
//      parent: null | { identifier, title, description } }
CONTEXT_CAPS      // { comments: 40, subtasks: 20, subtaskComments: 5, text: 2400 }
CONTEXT_WANTS     // ['comments', 'subtasks', 'parent']
CONTEXT_TIMEOUTS  // { request: 10_000, total: 30_000 }
```

Linear or Jira is chosen by `project.intake.kind === 'jira'`; `deps` takes `fetchImpl`,
`jiraAsk` and `now`, so every test runs without a network and without waiting. **Never throws**:
a tracker that is unreachable, refusing or not set up comes back as `ok: false` with the reason
and empty lists, because a session's start must not wait on a tracker. `reason` is also used when
`ok` is true, to name what was left out — older comments, subtasks over the cap, a subtask the
account may not read, a page that was refused, a part of the list the budget did not reach. A
session told what is missing can ask for it; one not told has been misled.

`want` is what the caller has a use for, and nothing else is requested or reported: the handover
for a fresh attempt asks for `['comments']`, because it is appended to a start prompt built from
the same ticket moments earlier that already carries the parent and the whole subtask list.
Without it the retry path made the same two dozen requests twice per Start and threw the second
set away.

Bounded in time as well as in size. Every request carries `AbortSignal.timeout(request)` — the
house pattern from `lib/heartbeat.mjs` — and the whole read carries `total`, checked before each
subtask and before the parent, so a Jira that stops answering costs a session its context rather
than its start. A partial read names the rest in `reason` instead of looking complete.

Bounded by construction: the comment connections are read with `first:` and an explicit
`orderBy: createdAt` (a Linear connection comes back newest first, so the first page is the
newest comments and `hasNextPage` is what says older ones exist; the default order is by when a
comment was last edited, which is not the order a conversation reads in). Jira reads one
further page of comments only when the ticket holds more than it was given, and keeps the page
it already has when that request is refused; subtasks are capped at 20, read one request each,
and told on when a subtask carried more comments than the ticket's own answer held. `since`
(ISO) keeps only comments written after it, on the
ticket and on its subtasks, and filters or marks nothing else — a subtask's status is where it
stands now, not news.

The Slack card shows no subtask count: neither intake path (`fetchNewIssues`, `searchLabelled`)
returns subtasks, so a count would mean another request per ticket at intake, where nobody has
asked for anything yet.

### `lib/worktree.mjs` (A3)

```js
prepareWorkspace(project, identifier, { attempt = 1 }) -> { dir, branch, mode, startSha? }
// `attempt` is 2 or more only after QA failed a task (`failed`, docs/design-control.md): the
// folder and branch are then `PROJ-12-attempt-N` / `ticket/proj-12-attempt-n`, so the fresh
// attempt neither reuses the folder it was meant to leave behind nor commits on the branch
// whose work was just rejected. `releaseWorkspace` and `sessionCommits` read it off the
// session; `attemptName` / `splitAttempt` are the one authority on the naming.
// worktree: as ensureWorktree today, under project.worktreeRoot from project.baseBranch
// in-place: { dir: project.repoDir, branch: <current branch>, mode: 'in-place', startSha: HEAD }
releaseWorkspace(project, session, { dryRun }) -> { removed, reason? }
// worktree: removeWorktree semantics, except that `session.dir` has the last word — when it is
// not the folder the project's current worktreeRoot works out to, nothing is removed and the
// mismatch is the reason. `worktreeRoot` can be changed between a session starting and
// closing, and a missing folder would otherwise read as "already gone" while the real worktree
// sat there with uncommitted work in it.
// in-place: { removed: false, reason: 'it is the project's own checkout' } always.
sessionCommits(project, session) -> { commits: string[], diffStat: string }
// worktree: baseBranch..branch.  in-place: startSha..HEAD, which is everything on that branch
// since the session started — the owner's own commits included. `reopen` resets `startSha`,
// so a reopened session does not claim what happened while it was closed.
```

`ensureWorktree`, `removeWorktree`, `worktreePlan` keep working with their current
arguments.

### `lib/platform.mjs` (A3)

```js
detectPlatform({ platform?, env?, readFile? }) -> 'linux' | 'wsl' | 'darwin' | 'unsupported'
terminalCommand(platform, { title, cwd, command: string[] }, { which }) -> { file, args } | null
// linux: first available of ptyxis, gnome-terminal, konsole, xterm
// wsl:   wt.exe (Windows Terminal) running the command through wsl.exe in cwd
// darwin: osascript driving Terminal.app
serviceFiles(platform, { nodePath, repoDir, envFile, path }) -> { kind, files: [{ path, content }], enable: string[][], start? }
// linux, and wsl with systemd: a systemd user unit. Its `enable` list begins with
// `loginctl enable-linger`, without which a --user manager — and the desk with it — stops when
// the person's last session ends, which on WSL means closing the last Ubuntu window. PATH is
// written quoted, because systemd reads Environment= as whitespace-separated assignments and
// a WSL PATH holds Windows folders with spaces in them.
// wsl without systemd: a Windows Startup .cmd that launches the daemon through wsl.exe, plus
// `start`, the command to run it NOW: the Startup file does nothing until the next sign-in, and
// an installed desk with nothing running must not read as success.
// darwin: a launchd agent plist.
```

Pure functions; the callers do the spawning and writing.

### `lib/terminals.mjs` (A3)

Unchanged contract. `sessionProcesses` additionally recognises the window launchers
`terminalCommand` produces for Linux terminals other than ptyxis. On `wsl` and `darwin`
closing windows is best effort and may close none; that is reported, not hidden.

### CLI (A4) — `bin/ticket-desk.mjs`, `lib/setup.mjs`, `lib/doctor.mjs`

- `ticket-desk doctor` — read-only health check, one line per check with the fix when it
  fails, exit 1 if any fail: Node ≥ 22, `git`, `claude` on PATH and logged in, env file
  exists with mode 600, Slack tokens valid, required scopes present (reports each missing
  scope and what stops working without it), Linear key valid, **the daemon is running**, and
  per project: repo is a git checkout, its `baseBranch` exists in that repository, channel
  reachable and the bot is a member, allow entries not rejected (with the reason for each),
  which profile it uses and whether that profile can run code from the repository, MCP config
  file exists, platform supported, and — for a project with `aws` — its cloud access
  (`checkAws`): `aws sts get-caller-identity` through the injected runner, as an argument list,
  reporting a stale login with the exact `aws sso login` line, naming the role it assumes,
  **failing** a `read-only` project whose role does not read as read-only, and reporting an
  `admin` project as a third verdict, `warn` (`ok: true, warn: true`), which is neither a
  failure nor a line the owner should skim past. A project with no channel yet is a failure whose fix
  line is `link <project-id>`: unlinked is a legitimate loaded state, but a project that
  receives nothing is not a desk that is ready.
  The running check reads `<stateDir>/daemon.json`, which the daemon writes on start and
  removes on `SIGTERM`, and confirms the process is alive. Every document sends people here
  first when something seems wrong, so a desk that is not running must not read as a clean bill
  of health. Its fix line is the command that starts it on this machine, which the CLI works
  out. The `/invite` fix line names the bot `auth.test` reports, not the manifest's name,
  because a workspace can hold two desks.
- `ticket-desk setup` — the wizard. Order: explain what it will do → create the Slack app
  (asks for a name for it, splices that into the manifest, prints a link that opens Slack's
  "create from manifest" page pre-filled, and the four Slack steps to make — the last of which
  is `/invite`, because nothing after this can read a channel the desk is not in) → paste the
  two tokens (hidden input, shape checked, verified live) → Linear key (same) → choose the
  channel (offered as a numbered list of the channels the desk can see, or an id, or a link
  with one in it) → find the approver (post a message and press Enter, or paste the member id;
  a channel it cannot read yet is reported with the `/invite` line and asked again, never
  thrown out of the run) → add the first project, **unless `projects.json` already describes
  some**, which are listed and left exactly as they are → write the env file (600) and
  `projects.json`, adding to the projects already there rather than over them → install the
  service (a failure here is printed with what to type instead, and the run carries on) → run
  `doctor`. Every step can be re-run; nothing already valid is asked again.
- `ticket-desk project add` — repo path, name, Linear team key + Linear project (or none),
  mode, profile, channel (an existing channel id, or unlinked for `link` later).
- `ticket-desk service install` — writes what `serviceFiles` returns and enables it.
- `ticket-desk run` — runs the daemon in the foreground.

`lib/doctor.mjs` exports pure check functions taking injected `fetchImpl` / `run` so they
are unit-tested without a network. `lib/setup.mjs` exports the pure parts (manifest link
builder, manifest renamer, channel-id reader, token shape checks, env-file and projects-file
writers, and the reader that finds the projects already on file).

Slack scopes in `setup/slack-app-manifest.yml`: `chat:write`, `channels:history`,
`groups:history`, `files:read`, `files:write`, `channels:read`, `groups:read`. The name in the
file is `Ticket Desk`, and setup replaces it with whatever the owner calls their own desk.
**Each person's desk needs its own Slack app**: two daemons on one app would each receive only
some of the events — and two apps with the same name cannot be told apart in `/invite`, which
is why the name is asked for.

### `daemon.mjs` (integrator)

- Every Slack call takes its channel from the project or the session, never from a global.
- A project with `aws` is asked `cloudReadiness` on the turn that will be a session's **first**
  (`cloudCheckDue`), which covers a session created here, a fresh attempt created by `failed` and
  started later, and a thread reopened before anything ran. When the session is being created it
  is asked **before** the workspace is made, so a refusal leaves no folder, branch or session
  behind. `refuse` ends the turn with the login line in the thread and the card not marked as
  started; otherwise any message is posted once, after `onAccepted`, and never on a later turn.
- Session creation uses `prepareWorkspace`; an in-place project runs one session at a time
  (a second request is refused with the identifier of the one holding it). That check runs on
  **every** turn, not only when a session is created: a stored session whose first turn never
  finished would otherwise be replied to without it ever being asked.
- A card is marked "Started by …" only once `converse` has accepted the request, through its
  `onAccepted` callback. A card that says work started when the desk refused to start anything
  is an error wearing the look of success.
- `close` marks the thread as closing while it works, and a turn refuses to start on a thread
  on that list: the close takes several Slack calls, and a turn started in the middle would be
  released out from under and would write the thread back open when it ended. Each turn's store
  write is merged into what is on file rather than replacing it, for the same reason.
- `link <project-id>` calls `linkProject`, reloads the registry, confirms in the channel (and
  says so when the project was moved from another one). A refusal is answered with one fixed
  sentence per class, chosen from `error.reason`; the detail goes to the log on the PC, because
  the reply lands in a channel no project owns.
- A ticket's first turn carries its context: `fetchTicketContext` is called on the start path
  and its answer handed to `buildStartPrompt`. It cannot block or fail the start — it never
  throws, and a context it could not read renders nothing and is logged on the PC. It is read
  **after** `cloudReadiness` has settled, so a project refused for want of cloud access never
  spends a tracker read — one request on Linear, and up to two dozen on Jira — on a turn that
  was never going to run. The refusing questions come first, and the paid-for ones after.
- Attachments are given back as well as taken: a dismissed card's files are removed, and at
  start-up the desk clears copied files older than a week that no open session names.
- Poll intake is started with `startIntake`; its `postCardFor(project)` posts into that
  project's channel.
- `notifyRequester` is called when a ticket session starts and when it is closed.
- After each turn the session's `lastReport` is stored (cut to 4000 characters).
- `close` uses `releaseWorkspace` and `sessionCommits`; the archive and the Slack upload are
  unchanged.
- `reopen` prepares the workspace of the attempt the session is really on
  (`reopenAttempt(session)`) and stores what was prepared (`reopenedSession`), so the folder on
  disk and the folder the session names cannot disagree. A thread reopened after a failed QA is
  on attempt 2: without the attempt it would be handed a fresh copy of the branch QA rejected,
  and the next turn would be started in the attempt-2 folder the close had already removed.
- At start-up, cards that arrived while the PC was off are caught up in **every** linked
  channel, not only the channels of `webhook` projects: a legacy desk's cloud webhook posts
  cards whatever its own `intake` setting says, and invariant 8 keeps that working.
- The registry is reloaded on `link` only; other edits to `projects.json` need a restart
  (stated in the docs). A poll project's card is posted to the channel the registry holds at
  that moment, so a project linked while the desk is running needs no restart either.

## Tests

`npm test` must stay green at every commit. Every new module is test-first with its own file
under `test/`. Existing test files change only where this contract changes behaviour, and
each such change carries a comment saying which section of this file required it.
