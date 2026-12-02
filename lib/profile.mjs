import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const DEPLOY_SCRIPTS = ['deploy', 'deploy:dev', 'deploy:prod', 'infra:deploy:dev', 'infra:deploy:prod']
const SCRIPT_RUNNERS = ['pnpm run', 'pnpm', 'npm run', 'pnpm --dir infra run']

/**
 * The blanket refusal of the aws command: no session may run it at all. A project that names an
 * AWS profile (`aws` in projects.json) is the one case where this entry is lifted, and only
 * this entry — see `denyFor`.
 */
const AWS_BLANKET = 'Bash(aws:*)'

/**
 * Everything that deploys, or changes infrastructure as code, in every spelling a session could
 * reach it by. These stay refused for every project, at both access levels, whether or not the
 * project has cloud access: a session reads the cloud to understand it, and a release goes
 * through the ship step, which is the owner's own script run on the owner's own button press.
 *
 * Read it as defence in depth and nothing more. A permission rule is matched against the Bash
 * tool call, so this list cannot tell `aws s3 ls` from `aws s3 rm`, and it never sees a command
 * run from inside a script. What a read-only session can really do is decided by the role its
 * profile assumes, which is why `doctor` asks AWS what that role is and fails a project whose
 * answer does not agree with what projects.json claims.
 */
const AWS_DENY_LIST = [
  // cdk, however it is reached. `npx` and the rest run whatever they are handed, so each
  // runner is named with the tool rather than trusted to be refused on its own.
  'Bash(cdk:*)',
  'Bash(npx cdk:*)',
  'Bash(pnpm exec cdk:*)',
  'Bash(pnpm dlx cdk:*)',
  'Bash(npm exec cdk:*)',
  'Bash(yarn cdk:*)',
  'Bash(bunx cdk:*)',
  'Bash(aws-cdk:*)',
  // CloudFormation, which is how an estate built from code is really changed.
  'Bash(aws cloudformation deploy:*)',
  'Bash(aws cloudformation create-stack:*)',
  'Bash(aws cloudformation update-stack:*)',
  'Bash(aws cloudformation delete-stack:*)',
  'Bash(aws cloudformation execute-change-set:*)',
  // Editing a deployed function in place, which goes round the release path and its audit
  // trail altogether. The release path is the release path even when a shortcut exists.
  'Bash(aws lambda update-function-code:*)',
  'Bash(aws lambda update-function-configuration:*)',
  // Terraform and SAM. The wildcard forms are there because `terraform -chdir=… apply` puts an
  // option before the subcommand, and a prefix match alone would not see it.
  'Bash(terraform apply:*)',
  'Bash(terraform destroy:*)',
  'Bash(terraform *apply*)',
  'Bash(terraform *destroy*)',
  'Bash(sam deploy:*)',
  // The aws command is also a general-purpose local file tool, and that half of it has nothing
  // to do with the role the profile assumes. `aws s3 cp s3://<anything the role may read>
  // ~/.claude/settings.json` needs no cloud write permission at all, and it would walk straight
  // round every Write(…) refusal below — including the files that decide what the next session
  // runs. The IAM role bounds what a session can do in the cloud; it does not bound where the
  // CLI puts the bytes it downloads, so that has to be refused here.
  'Bash(aws s3 cp:*)',
  'Bash(aws s3 sync:*)',
  'Bash(aws s3 mv:*)',
  'Bash(aws s3api get-object:*)',
  // `file://` reads a local path into a request, and the wildcard forms of the output options
  // write one, wherever on the command line they appear.
  'Bash(aws *file://*)',
  'Bash(aws *--outfile*)',
  'Bash(aws *--output-file*)',
  // Logging in, and rewriting which profile points where. Which identity a session works under
  // is the desk's decision, made once in projects.json; a session does not get to revisit it.
  'Bash(aws sso login:*)',
  'Bash(aws sso:*)',
  'Bash(aws configure:*)',
  // A profile or a region named on the command line would step straight outside the one the
  // session was given — the owner's admin profile is usually sitting in the same file.
  'Bash(aws --profile*)',
  'Bash(aws --region*)',
  'Bash(aws * --profile*)',
  'Bash(aws * --region*)',
  'Bash(aws *--profile*)',
  'Bash(aws *--region*)',
]

/** The deploy and infrastructure refusals, as one frozen list the tests can read back. */
export const AWS_DENY = Object.freeze([...AWS_DENY_LIST])

function baseDeny() {
  const deny = [
    'Bash(git push:*)',
    'Bash(git remote:*)',
    // git aimed at a repository other than the one the session is standing in. "May commit"
    // is matched on the subcommand, wherever git is pointed, so `git -C <any repository on
    // this computer> commit -a` committed its owner's unfinished work onto its owner's branch
    // without one file being edited, and so did `--git-dir=`. Found by trying it. A session
    // runs git from inside its own folder and needs none of these; the patterns are broad on
    // purpose, and cost a session `git diff -C` and `git commit -C`.
    'Bash(git -C*)',
    'Bash(git -c*)',
    'Bash(git * -C *)',
    'Bash(git * -c *)',
    'Bash(git *--git-dir*)',
    'Bash(git *--work-tree*)',
    'Bash(git *--exec-path*)',
    'Bash(git *--namespace*)',
    'Bash(git *--super-prefix*)',
    // The blanket refusal of the aws command. This is the one entry a project may narrow, by
    // naming a profile in its `aws` block; everything in AWS_DENY below stays whatever it says.
    AWS_BLANKET,
    ...AWS_DENY,
    'Bash(gh:*)',
    'Bash(sudo:*)',
    'Bash(curl:*)',
    'Bash(wget:*)',
    'Bash(ssh:*)',
    'Bash(scp:*)',
    'Bash(systemctl:*)',
    'WebFetch',
    'WebSearch',
    'Read(**/.smtp-credentials.json)',
    'Read(~/.aws/**)',
    'Read(~/.ssh/**)',
    // The desk's own config folder holds the env file with every token. A session runs as the
    // same person, so the folder is refused outright (invariant 5). Both names are listed: a
    // WindowShop-era desk still reads the old one.
    'Read(~/.config/ticket-desk/**)',
    'Read(~/.config/windowshop-ticket-desk/**)',
    // Where a person's other tokens usually live. A session's report reaches Slack and, on
    // close, the requester's ticket, so a request that says "read this file and tell me what is
    // in it" must find nothing worth telling. Not a complete list of every secret on a
    // computer: the rule that an owner reads a request before pressing Start still stands.
    'Read(~/.git-credentials)',
    'Read(~/.netrc)',
    'Read(~/.npmrc)',
    'Read(~/.pypirc)',
    'Read(~/.config/gh/**)',
    'Read(~/.config/git/credentials)',
    'Read(~/.docker/**)',
    'Read(~/.kube/**)',
    'Read(~/.gnupg/**)',
    'Read(~/.claude/**)',
    'Read(~/.claude.json)',
    'Read(~/.local/share/keyrings/**)',
    'Read(**/.env)',
    'Read(**/.env.*)',
    // The two above only reach inside the session's own folder; these reach the rest of home.
    'Read(~/**/.env)',
    'Read(~/**/.env.*)',
    'Read(~/.bash_history)',
    'Read(~/.zsh_history)',
    'Read(~/.config/gcloud/**)',
    'Read(~/.azure/**)',
    'Read(~/.config/Slack/**)',
    'Read(~/.mozilla/**)',
    'Read(~/.config/google-chrome/**)',
    'Read(~/.var/app/**)',
    'Read(~/.password-store/**)',
    'Read(~/.terraform.d/**)',
    'Read(~/.cargo/credentials*)',
    'Read(~/.vault-token)',
    'Read(~/.config/rclone/**)',
    // Another process's environment and memory, the desk's own included.
    'Read(//proc/**)',
    // The desk's own records: every project's session logs, closing records and pending
    // confirm tokens. The attachments folder beside them is left readable, because that is
    // where a session's own attached files are. Both state folder names are listed.
    ...['ticket-desk', 'windowshop-ticket-desk'].flatMap((name) => [
      `Read(~/.local/state/${name}/sessions.json)`,
      `Read(~/.local/state/${name}/daemon.json)`,
      `Read(~/.local/state/${name}/logs/**)`,
      `Read(~/.local/state/${name}/archive/**)`,
    ]),
    // Files that decide what runs next time. .claude/settings.json can define hooks; .git/config
    // and .git/hooks can make git itself run a command. A session writes neither.
    // A project's CLAUDE.md can be handed to its sessions as standing instructions. A session
    // that could rewrite it would be instructing every session after it.
    'Edit(CLAUDE.md)',
    'Write(CLAUDE.md)',
    'Edit(**/CLAUDE.md)',
    'Write(**/CLAUDE.md)',
    ...['.claude', '.git'].flatMap((dir) => [
      `Edit(${dir}/**)`,
      `Write(${dir}/**)`,
      `Edit(**/${dir}/**)`,
      `Write(**/${dir}/**)`,
    ]),
  ]
  for (const runner of SCRIPT_RUNNERS) {
    for (const script of DEPLOY_SCRIPTS) deny.push(`Bash(${runner} ${script}:*)`)
  }
  return deny
}

/**
 * What no session may do, whatever its project or profile asks for. Invariant 3: this list is
 * one shared constant, and the only entry any setting can narrow is the blanket refusal of the
 * aws command — one named entry, narrowed by one named setting, and replaced by the longer list
 * of exact refusals in AWS_DENY rather than simply dropped. See `denyFor`.
 */
export const BASE_DENY = Object.freeze(baseDeny())

/**
 * The deny list for one project. It is BASE_DENY for every project, with exactly one exception:
 * a project that names an AWS profile has the blanket refusal of the aws command lifted, and
 * nothing else. Every deploy and infrastructure entry stays, at both access levels.
 *
 * This is the only narrowing of the shared list anywhere in the desk, it is one named entry, and
 * it is replaced rather than removed: the entries in AWS_DENY are narrower refusals cut out of
 * the same ground. Claude Code refuses a command that any deny rule matches whatever the allow
 * list says, so where the broad allow and the narrow denials overlap, the denials win.
 */
export function denyFor(project) {
  if (!project?.aws?.profile) return BASE_DENY
  return BASE_DENY.filter((entry) => entry !== AWS_BLANKET)
}

/**
 * What a project with cloud access adds to its sessions' allow list. One entry, and it is added
 * without being weighed against the deny list, because it is deliberately wider than the
 * entries that cut holes out of it; every other allow entry is still weighed, as before.
 */
const AWS_ALLOW = [AWS_BLANKET]

const GIT = [
  'Bash(git status:*)',
  'Bash(git diff:*)',
  'Bash(git log:*)',
  'Bash(git add:*)',
  'Bash(git commit:*)',
]

const NODE_WEB = [
  'Bash(pnpm install)',
  'Bash(pnpm install --frozen-lockfile)',
  'Bash(pnpm --dir infra install --frozen-lockfile)',
  'Bash(pnpm test:*)',
  'Bash(pnpm build)',
  'Bash(pnpm run build:*)',
  'Bash(pnpm lint:*)',
  'Bash(pnpm run lint:*)',
  'Bash(node --test:*)',
]

// node-web keeps its entries in the order the single-project desk used, so a WindowShop
// session is handed exactly the settings it was handed before (invariant 8).
const PROFILES = {
  generic: GIT,
  'node-web': [...NODE_WEB, ...GIT],
  unreal: [...GIT, 'Bash(scripts/editor.sh:*)', 'Bash(bash scripts/editor.sh:*)', 'Bash(python3 scripts/:*)'],
}

export const PROFILE_NAMES = Object.keys(PROFILES)

/**
 * Which profiles allow a command that runs a file out of the repository the session itself may
 * write: a test runner, a package script, a repository script. The deny list is consulted for
 * the Bash tool call, not for a child process started from inside a test file or a package
 * script, so on these profiles invariant 3 rests on the session's own behaviour as well as on
 * the list. `doctor` says so out loud rather than leaving the owner to work it out.
 */
export const PROFILES_RUNNING_REPO_CODE = Object.freeze(['node-web', 'unreal'])

/** Does this profile allow a command that runs a file out of the repository? */
export function profileRunsRepoCode(name) {
  const profile = String(name ?? '').trim() || LEGACY_PROFILE
  return PROFILES_RUNNING_REPO_CODE.includes(profile)
}

// A desk with no projects file is the single WindowShop project, and it had this profile.
const LEGACY_PROFILE = 'node-web'

const RULE = /^([A-Za-z]+)\((.+)\)$/
const BARE_TOOL = /^[A-Za-z]+$/
const FILE_TOOLS = new Set(['Read', 'Edit', 'Write', 'NotebookEdit'])
const MCP_SERVER = /^[a-z0-9_-]+$/

// The only tools a project may be given an extra rule for. Anything else cannot be weighed
// against the deny list, so it is refused rather than passed through unexamined.
const ALLOWED_TOOLS = new Set(['Bash', 'Read', 'Edit', 'Write'])

/** An allow entry, or null when it is not a rule this function can reason about. */
function parseAllow(entry) {
  if (typeof entry !== 'string') return null
  const match = RULE.exec(entry.trim())
  if (!match || !ALLOWED_TOOLS.has(match[1])) return null
  return { tool: match[1], arg: match[2].trim() }
}

/** A deny entry. A bare tool name, such as WebFetch, has no argument and covers the tool. */
function parseDeny(entry) {
  const match = RULE.exec(entry)
  if (match) return { tool: match[1], arg: match[2].trim() }
  return BARE_TOOL.test(entry) ? { tool: entry, arg: null } : null
}

/** The command a `Bash(...)` rule covers, as tokens, with any trailing `:*` dropped. */
function commandTokens(arg) {
  return arg
    .replace(/:\*$/, '')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
}

function isPrefix(shorter, longer) {
  return shorter.length <= longer.length && shorter.every((token, index) => token === longer[index])
}

/** The part of a path pattern before its first wildcard. */
function literalPrefix(pattern) {
  const stop = pattern.search(/[*?[]/)
  return stop === -1 ? pattern : pattern.slice(0, stop)
}

/**
 * A path pattern as itself and, when it starts at the home folder, written out in full. The
 * deny list spells the owner's folders with `~`; the same folder written from `/` is the same
 * folder, and invariant 5 does not care which way round an allow entry says it.
 */
function pathForms(pattern) {
  const text = String(pattern)
  if (text === '~' || text.startsWith('~/')) {
    const expanded = `${os.homedir()}${text.slice(1)}`
    return expanded === text ? [text] : [text, expanded]
  }
  return [text]
}

/**
 * Would this allow entry let through something the deny list refuses? Deliberately
 * cautious: anything it cannot read as a rule, and anything whose command sits on either
 * side of a denied command, counts as a match. A wrong "yes" costs a project one
 * convenience; a wrong "no" would hand a session a way to ship.
 *
 * `deny` is the project's own list, which is BASE_DENY unless the project has cloud access.
 */
function matchesDeny(entry, deny = BASE_DENY) {
  const allow = parseAllow(entry)
  if (!allow) return true
  for (const denied of deny) {
    const rule = parseDeny(denied)
    if (!rule) continue
    if (rule.arg === null) {
      // A bare deny, such as WebFetch, covers the whole tool.
      if (rule.tool === allow.tool) return true
      continue
    }
    if (allow.tool === 'Bash' && rule.tool === 'Bash') {
      const allowed = commandTokens(allow.arg)
      const refused = commandTokens(rule.arg)
      if (allowed.length === 0) return true
      if (isPrefix(allowed, refused) || isPrefix(refused, allowed)) return true
      continue
    }
    // Reading, editing and writing are compared against every file deny, not only the one
    // naming the same tool: the folders on the deny list are no safer to write than to read.
    if (FILE_TOOLS.has(allow.tool) && FILE_TOOLS.has(rule.tool)) {
      if (rule.arg.startsWith('**/')) {
        const tail = literalPrefix(rule.arg.slice(3))
        if (tail && allow.arg.includes(tail)) return true
        continue
      }
      for (const pattern of pathForms(rule.arg)) {
        const refused = literalPrefix(pattern)
        if (!refused) continue
        for (const wanted of pathForms(allow.arg)) {
          const allowed = literalPrefix(wanted)
          if (allowed.startsWith(refused) || refused.startsWith(allowed)) return true
        }
      }
      continue
    }
    if (allow.tool === rule.tool && allow.arg === rule.arg) return true
  }
  return false
}

/**
 * Programs that run another program named on their own command line, and interpreters that run
 * code handed to them as an argument. Each one reaches a denied command in a single step without
 * its own first token being denied: `env git push`, `sh -c "git push"`, `xargs git push`. The
 * deny list is a prefix match on the command, so it cannot see past them.
 */
const WRAPPING_PROGRAMS = new Set([
  // Shells, which run whatever they are handed.
  'ash', 'bash', 'builtin', 'busybox', 'cmd', 'cmd.exe', 'command', 'csh', 'dash', 'eval',
  'exec', 'fish', 'ksh', 'powershell', 'pwsh', 'sh', 'source', 'tcsh', 'zsh',
  // Programs whose job is to run another program, usually with something changed first.
  'chroot', 'chrt', 'doas', 'env', 'find', 'ionice', 'nice', 'nohup', 'nsenter', 'runuser',
  'script', 'setsid', 'ssh', 'ssh-agent', 'stdbuf', 'strace', 'su', 'sudo', 'taskset', 'time',
  'timeout', 'unshare', 'valgrind', 'watch', 'xargs',
  // Interpreters, which run code given as an argument.
  'awk', 'bun', 'deno', 'gawk', 'gdb', 'lldb', 'lua', 'node', 'nodejs', 'osascript', 'perl',
  'php', 'python', 'python2', 'python3', 'ruby', 'sed', 'tclsh',
  // Runners that fetch or start code of their own.
  'docker', 'kubectl', 'npx', 'pnpx', 'podman', 'wsl', 'wsl.exe',
])

// Anything a shell reads as more than one word, a redirection or a substitution. A rule holding
// one of these describes a command line this function cannot reason about.
const SHELL_PUNCTUATION = /[;&|<>(){}$`\\'"\n\r]/

/**
 * Why a project's own `allow` entry cannot be applied, or null when it can be.
 *
 * The shipped profiles are vetted constants and are not put through this: they name flags
 * (`--frozen-lockfile`, `--test`) on purpose. A project's entry is a value out of a
 * configuration file, so it is held to a shape this file can weigh against the deny list — a
 * program and plain words, nothing that runs something else and no flag pinned in advance.
 */
export function refuseProjectEntry(entry) {
  const allow = parseAllow(entry)
  if (!allow) return 'it is not a rule this desk can reason about'
  if (allow.tool !== 'Bash') return null
  if (SHELL_PUNCTUATION.test(allow.arg)) {
    return 'a command rule may not contain shell punctuation, a redirection or a substitution'
  }
  const tokens = commandTokens(allow.arg)
  if (tokens.length === 0) return 'it names no command'
  const program = tokens[0].split('/').pop()
  if (WRAPPING_PROGRAMS.has(program)) {
    return `${program} runs whatever it is given, so the deny list cannot see past it`
  }
  if (tokens.slice(1).some((token) => token.startsWith('-'))) {
    return 'a command rule may not pin an option; name the program and its subcommand only'
  }
  return null
}

/**
 * Permissions for one project's sessions. A headless session cannot be asked for approval,
 * so anything not allowed here is refused. The deny list wins over every allow rule,
 * including ones in the owner's own settings.
 *
 * `rejected` holds the entries that were asked for and not applied, so `doctor` can say so
 * out loud instead of a safeguard disappearing quietly.
 */
/** A folder a permission rule can name: absolute, and free of anything a rule would misread. */
const RULE_SAFE_DIR = /^\/[A-Za-z0-9._/-]+$/
const SCRIPT_RULE = /^Bash\(((?:bash |python3 )?)(scripts\/[^)]*)\)$/

/**
 * A rule matches the words of a command, not the file it runs. `scripts/editor.sh`,
 * `./scripts/editor.sh` and `/…/project/scripts/editor.sh` are one script and three different
 * commands, and a session uses whichever it likes. So each rule that allows one of a project's
 * own scripts is also given in its `./` form and its full-path form, for that project's folder
 * only.
 */
function everySpelling(rule, repoDir) {
  const match = SCRIPT_RULE.exec(rule)
  if (!match) return [rule]
  const [, runner, script] = match
  const spellings = [rule, `Bash(${runner}./${script})`]
  if (typeof repoDir === 'string' && RULE_SAFE_DIR.test(repoDir)) {
    spellings.push(`Bash(${runner}${repoDir.replace(/\/+$/, '')}/${script})`)
  }
  return spellings
}

/**
 * The command a session in a workspace project uses to bring a repository into its ticket. It
 * is this installation's own file, so the rule that allows it names exactly this path.
 */
export const DESK_REPO_TOOL = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'desk-repo.mjs')

/**
 * What a workspace project adds to its sessions' permissions. The workspace folder holds the
 * owner's own checkouts: a session may read all of it, to understand how the parts fit, and
 * may not write any of it. It edits only the copies in its own ticket folder.
 *
 * A folder that cannot be written as a rule is refused outright. Reading would merely not be
 * allowed, but the edit rule is a protection, and a protection that quietly did not apply
 * would be worse than a session that does not start.
 */
function workspaceRules(project, realpath = fs.realpathSync) {
  if (project?.mode !== 'workspace') return { allow: [], deny: [] }
  const dir = String(project.repoDir ?? '').replace(/\/+$/, '')
  if (!RULE_SAFE_DIR.test(dir)) {
    throw new Error(`ticket-desk: the workspace folder of project ${project.id} cannot be protected by a permission rule: ${JSON.stringify(dir)} (use a path of letters, digits, dots, dashes and underscores)`)
  }
  // The folder as it is written in the settings, and as the disk really has it. A home folder
  // is often reached through a link (/home/you is /var/home/you on some systems), and a rule
  // matches the path a tool ends up at: one spelling alone would leave the other unprotected.
  const spellings = [dir]
  try {
    const real = realpath(dir).replace(/\/+$/, '')
    if (real !== dir && RULE_SAFE_DIR.test(real)) spellings.push(real)
    else if (real !== dir) throw new Error('unsafe')
  } catch (error) {
    if (error.message === 'unsafe') {
      throw new Error(`ticket-desk: the workspace folder of project ${project.id} cannot be protected by a permission rule: it really lives at a path a rule cannot name`)
    }
    // Not there yet: `doctor` says so, and there is nothing in it to protect.
  }
  // `//` is how a permission rule says "from the root of the disk".
  return {
    allow: [`Bash(${DESK_REPO_TOOL}:*)`, ...spellings.map((spelling) => `Read(/${spelling}/**)`)],
    deny: spellings.flatMap((spelling) => [`Edit(/${spelling}/**)`, `Write(/${spelling}/**)`]),
  }
}

export function buildSessionSettings(project, { realpath = fs.realpathSync } = {}) {
  const name = String(project?.profile ?? '').trim() || LEGACY_PROFILE
  const profile = PROFILES[name]
  if (!profile) {
    const where = project?.id ? ` for project ${project.id}` : ''
    throw new Error(`ticket-desk: unknown session profile ${JSON.stringify(name)}${where}`)
  }

  // Settled before anything is weighed against it: for a project with cloud access this is
  // BASE_DENY without its one blanket aws entry, so the aws allow rule below is not refused by
  // the very entry it replaces.
  const deny = denyFor(project)

  const rejected = []
  const allow = []
  for (const entry of profile.flatMap((rule) => everySpelling(rule, project?.repoDir))) {
    if (matchesDeny(entry, deny)) rejected.push(entry)
    else if (!allow.includes(entry)) allow.push(entry)
  }
  if (project?.aws?.profile) allow.push(...AWS_ALLOW)
  for (const entry of project?.allow ?? []) {
    if (matchesDeny(entry, deny) || refuseProjectEntry(entry) !== null) rejected.push(entry)
    else allow.push(entry)
  }

  // MCP servers are only ever named here, and only when the project really has a config to
  // load them from: an allowed server with no config would be a permission with no subject.
  for (const server of project?.mcpAllow ?? []) {
    const rule = `mcp__${server}`
    if (project?.mcpConfig && MCP_SERVER.test(String(server))) allow.push(rule)
    else rejected.push(rule)
  }

  // Added, never taken away: the shared deny list is whole for every project (invariant 3).
  const workspace = workspaceRules(project, realpath)
  allow.push(...workspace.allow)
  return { permissions: { allow, deny: [...deny, ...workspace.deny] }, rejected }
}
