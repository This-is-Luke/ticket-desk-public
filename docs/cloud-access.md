# How to give one project read-only cloud access

By default no session may run `aws` at all. For some work that is the wrong answer: a ticket
that says "the uploads are failing in the test environment" cannot be looked into from the
repository alone. This gives one project's sessions an AWS profile of their own, so they can
look at the live system and read what is really happening.

They still cannot change it. Deploys remain the ship button's job — your script, your press.

## What it is, in one paragraph

You name a profile from your own AWS configuration and say what kind of profile it is. The
desk puts that profile in the session's environment, takes its own credentials out, and allows
the `aws` command while keeping every deploy and infrastructure command refused. `doctor` asks
AWS who the profile really is, and says so, because that is the part that actually decides what
a session can do.

## Steps

### 1. Make a read-only role, and a profile that assumes it

In the account the project works in, make a role whose permissions are read-only — AWS's own
`ReadOnlyAccess` is a reasonable start, `ViewOnlyAccess` or `SecurityAudit` where you want
less — and a profile in `~/.aws/config` that assumes it. A name saying what it is helps: the
check below looks for `read-only`, `readonly`, `-ro`, `view-only` or `security-audit` in the
role name, and tells you off when a project calls itself read-only and the role does not say so.

```ini
[profile acme-dev-ro]
sso_start_url = https://example.awsapps.com/start
sso_region = eu-west-1
sso_account_id = 000000000000
sso_role_name = AcmeReadOnly
region = eu-west-1
```

Log in once: `aws sso login --profile acme-dev-ro`.

### 2. Name it in `projects.json`

```json
{
  "id": "acme",
  "name": "Acme",
  "channelId": "C0123ABCD",
  "repoDir": "/home/you/dev/acme",
  "mode": "worktree",
  "worktreeRoot": "/home/you/dev/trees/acme",
  "profile": "node-web",
  "aws": {
    "profile": "acme-dev-ro",
    "access": "read-only",
    "region": "eu-west-1",
    "required": false
  }
}
```

| Key | Meaning |
|---|---|
| `profile` | A profile in your own AWS configuration. Lower-case letters, digits and dashes. |
| `access` | `read-only` or `admin`. Not a permission the desk grants — see below. |
| `region` | Optional. The region the session works in. Left out, it has none. |
| `required` | Optional, default false. True means a session will not start while the login is stale. |

Leave `aws` out and nothing changes: the project behaves exactly as every project did before
this existed. Restart the desk after editing the file.

### 3. Run `ticket-desk doctor`

```
ok   project acme cloud access: profile acme-dev-ro is logged in and assumes AcmeReadOnly
```

Three other things it can say:

- **Not logged in, or the session has expired** — a failure, with the exact line to type:
  `run: aws sso login --profile acme-dev-ro`.
- **Read-only in the file, not read-only in AWS** — a failure. The project claims its sessions
  may only look, and the role they would assume can write. Point the profile at a read-only
  role, or set `access` to `admin` so the sessions are told the truth.
- **An admin project** — a `warn` line saying out loud that sessions in this project hold
  credentials that can change the live system.

## What a session may and may not do

Allowed: the `aws` command.

Refused, at **both** access levels:

- `cdk` in every spelling, including through `npx`, `pnpm exec`, `pnpm dlx`, `npm exec`, `yarn`
  and `bunx`
- `aws cloudformation deploy` / `create-stack` / `update-stack` / `delete-stack` /
  `execute-change-set`
- `aws lambda update-function-code` / `update-function-configuration`
- `terraform apply`, `terraform destroy`, `sam deploy`
- `aws sso login`, `aws configure`
- any `--profile` or `--region` named on an `aws` command line, so a session cannot swap the
  profile it was given for another one sitting in the same file
- the `aws` forms that write or read a path on **this** computer: `aws s3 cp`, `aws s3 sync`,
  `aws s3 mv`, `aws s3api get-object`, anything with `file://` on the command line, and
  `--outfile` / `--output-file`

**Treat that list as defence in depth and nothing else.** A permission rule is matched against
the command the session asks to run: it cannot tell `aws s3 ls` from `aws s3 rm`, and it never
sees a command run from inside a script. What a read-only session can really do **in the cloud**
is decided by the role its profile assumes. That is the boundary, which is why `doctor` asks AWS
what the role is and fails a project whose answer disagrees with what the file claims.

The role is the boundary for cloud actions only. It says nothing about where the command puts
the bytes it reads, and the `aws` command is a perfectly good local file writer:
`aws s3 cp s3://<anything the read-only role may read> ~/.claude/settings.json` needs no write
permission in AWS at all, and that file decides what every session afterwards runs. That is why
the forms above are refused outright, and why the refusal is part of the deny list rather than
something the role is trusted to cover.

## The desk's own credentials never reach a session

Every session is started with every name a set of credentials, or a choice of which credentials
to use, can travel under removed from the environment it inherited — whether or not the project
has cloud access. The static pair and the session token (`AWS_ACCESS_KEY_ID`,
`AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`, `AWS_SECURITY_TOKEN`), the profile names
(`AWS_PROFILE`, `AWS_DEFAULT_PROFILE`), the container credential endpoint and its token
(`AWS_CONTAINER_CREDENTIALS_FULL_URI`, `AWS_CONTAINER_CREDENTIALS_RELATIVE_URI`,
`AWS_CONTAINER_AUTHORIZATION_TOKEN`), the web identity role and its token file (`AWS_ROLE_ARN`,
`AWS_WEB_IDENTITY_TOKEN_FILE`), the two file redirections (`AWS_SHARED_CREDENTIALS_FILE`,
`AWS_CONFIG_FILE`) and the regions (`AWS_REGION`, `AWS_DEFAULT_REGION`). A key pair is one
source of credentials among several, and the others are just as usable by anything a session
starts. You start the desk from your own shell, and your own shell may well have your own
credentials in it. A project with cloud access then gets its own profile put in, and nothing
else: the session can only be whoever that profile is.

The regions are on that list for a different reason. A region the project did not choose would
make a read in the wrong place look like an empty answer, which reads as a fact and is not one.

## When the login goes stale

Session tokens expire. The question is asked on whichever turn is a session's first — a Start,
the first go at a fresh attempt after QA sent a task back, or the first turn in a thread that was
reopened before anything ran in it — and not again after that. What happens then depends on
`required`:

- **`required: true`** — nothing is started, and the thread says what to type. The work cannot
  be done without reading the live system, and a session that spent its turn discovering it had
  no credentials would report something misleading.
- **`required: false`** (the default) — the session starts, and one line in the thread says
  cloud access is not available for this run and how to fix it. Most of the work is in the
  repository; refusing to start would be the worse answer.

## What the session is told

A read-only project's rules gain one sentence: it has read-only cloud access through the profile
in its environment, it should read whatever helps it understand the live system, and it must
never attempt a change. An admin project's rules say instead that the profile can change things,
that reading is always fine, and that nothing in the cloud changes unless the approver asks for
that exact change in the thread.

Both are still told: never deploy, never push.
