/**
 * The health check. One line per thing that has to be true, and for anything that is not,
 * the exact command or click that fixes it.
 *
 * Every check is a function with its outside world injected (`run`, `fetchImpl`, `statImpl`),
 * so the whole file is tested without a network and without touching this computer. A check
 * that cannot be carried out counts as a failure: a health check that cannot run must not
 * read as a clean bill of health.
 */

import nodeFs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { buildSlackRequest } from './slack.mjs'
import { jiraAuth, searchLabelled, whoAmI } from './jira.mjs'
import { identityArgs, loginHint, looksReadOnly, parseIdentity, withoutAwsCredentials } from './cloud.mjs'
import { loadNotesSettings } from './notes.mjs'

export const MINIMUM_NODE_MAJOR = 22

export const REQUIRED_SCOPES = [
  'chat:write',
  'channels:history',
  'groups:history',
  'files:read',
  'files:write',
  'channels:read',
  'groups:read',
]

const SCOPE_LOSSES = {
  'chat:write': 'the desk cannot say anything in Slack at all',
  'channels:history': 'your messages in public channels never reach the desk, so nothing can be started',
  'groups:history': 'your messages in private channels never reach the desk',
  'files:read': 'files you upload are not passed on',
  'files:write': 'ticket files and the closing record are not posted',
  'channels:read': 'setup cannot offer you a list of channels, so a channel id has to be typed in',
  'groups:read': 'setup cannot offer you a list of private channels, so an id has to be typed in',
}

/** What stops working without this scope, in one clause. */
export function explainScope(scope) {
  return SCOPE_LOSSES[scope] ?? `"${scope}" is not one this desk asks for`
}

const pass = (name, detail) => ({ name, ok: true, detail })
const fail = (name, detail, fix) => ({ name, ok: false, detail, fix })
/**
 * Something that is set up correctly and that the owner should still know. There is one of
 * these: a project whose sessions hold credentials that can change the live system. It is not a
 * failure — the owner chose it on purpose — and it must not read as a clean line either.
 */
const warn = (name, detail) => ({ name, ok: true, warn: true, detail })

/**
 * The last line of a run, which is the line that gets read when the rest is skimmed.
 *
 * A warning is counted on its own rather than folded in with the passes. The `warn` verdict
 * exists for the one thing an owner must not skim past — a project whose sessions hold
 * credentials that can change a live system — and ending forty lines with "All 43 checks
 * passed" is precisely the permission to skim past it.
 */
export function summaryLine(checks = []) {
  const failed = checks.filter((check) => !check.ok).length
  const warned = checks.filter((check) => check.ok && check.warn === true).length
  if (failed > 0) return `${failed} of ${checks.length} checks failed. Each one above says how to fix it.`
  if (warned > 0) return `All ${checks.length} checks passed, ${warned} with a warning above.`
  return `All ${checks.length} checks passed.`
}

/** One check as a person reads it: a verdict, and the fix on its own line when it failed. */
export function formatCheck(check) {
  // "ok", "warn" and "FAIL" are padded to the same width so a long run of checks reads as a column.
  const verdict = check.ok ? (check.warn ? 'warn' : 'ok') : 'FAIL'
  const head = `${verdict.padEnd(4)} ${check.name}: ${check.detail}`
  return check.ok || !check.fix ? head : `${head}\n      fix: ${check.fix}`
}

export function checkNode(version = process.version) {
  const major = Number.parseInt(String(version).replace(/^v/, '').split('.')[0], 10)
  const detail = String(version).replace(/^v/, '')
  if (Number.isInteger(major) && major >= MINIMUM_NODE_MAJOR) return pass('Node', detail)
  return fail(
    'Node',
    `${detail} is too old`,
    `install Node ${MINIMUM_NODE_MAJOR} or later, then run this again: ` +
      'curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt install -y nodejs'
  )
}

async function tryRun(run, file, args, options = {}) {
  try {
    const result = await run(file, args, options)
    return { found: true, ...result }
  } catch (error) {
    return { found: false, code: 127, stdout: '', stderr: error.message }
  }
}

export async function checkGit({ run }) {
  const result = await tryRun(run, 'git', ['--version'])
  if (result.found && result.code === 0) {
    return pass('git', result.stdout.trim().replace(/^git version /, '') || 'installed')
  }
  return fail('git', 'not installed, or not on the PATH', 'sudo apt install -y git')
}

export async function checkClaude({ run, claudeBin = 'claude' }) {
  const version = await tryRun(run, claudeBin, ['--version'])
  if (!version.found || version.code !== 0) {
    return fail(
      'Claude Code',
      `"${claudeBin}" did not answer`,
      'install it with npm install -g @anthropic-ai/claude-code, then run claude once to log in. ' +
        'If it is installed somewhere unusual, put its full path in TICKET_CLAUDE_BIN.'
    )
  }
  const status = await tryRun(run, claudeBin, ['auth', 'status'])
  let loggedIn = null
  try {
    loggedIn = JSON.parse(status.stdout).loggedIn === true
  } catch {
    loggedIn = status.found && status.code === 0 ? null : false
  }
  if (loggedIn === true) return pass('Claude Code', `${version.stdout.trim().split('\n')[0]}, logged in`)
  if (loggedIn === null) {
    return fail(
      'Claude Code',
      'installed, but this check could not tell whether anyone is logged in',
      `run ${claudeBin} auth status yourself; if it says you are not logged in, run ${claudeBin} auth login`
    )
  }
  return fail('Claude Code', 'installed, but nobody is logged in', `${claudeBin} auth login`)
}

export function checkEnvFile({ file, statImpl = nodeFs }) {
  let mode
  try {
    mode = statImpl.statSync(file).mode & 0o777
  } catch {
    return fail(
      'env file',
      `${file} is not there`,
      'run ticket-desk setup, which writes it for you'
    )
  }
  if (mode !== 0o600) {
    return fail('env file', `${file} mode is ${mode.toString(8)}, so others can read your tokens`, `chmod 600 ${file}`)
  }
  return pass('env file', `${file}, mode 600`)
}

async function slackCall(fetchImpl, token, method, body = {}) {
  if (!token) return { ok: false, error: 'no token' }
  try {
    const response = await fetchImpl(`https://slack.com/api/${method}`, buildSlackRequest(token, method, body))
    const result = await response.json().catch(() => ({}))
    return {
      ok: response.ok === true && result.ok === true,
      error: result.error ?? (response.ok === true ? null : `HTTP ${response.status}`),
      result,
      scopes: response.headers?.get?.('x-oauth-scopes') ?? null,
    }
  } catch (error) {
    return { ok: false, error: error.message }
  }
}

export async function checkSlackTokens({ appToken, botToken, fetchImpl = fetch }) {
  if (!appToken || !botToken) {
    return fail(
      'Slack tokens',
      `${!botToken ? 'SLACK_BOT_TOKEN' : 'SLACK_APP_TOKEN'} is not set`,
      'run ticket-desk setup and paste the token it asks for'
    )
  }
  const bot = await slackCall(fetchImpl, botToken, 'auth.test')
  if (!bot.ok) {
    return fail(
      'Slack tokens',
      `Slack refused SLACK_BOT_TOKEN: ${bot.error}`,
      'copy the Bot User OAuth Token again from the Slack app page (OAuth & Permissions), or run ticket-desk setup'
    )
  }
  const app = await slackCall(fetchImpl, appToken, 'apps.connections.open')
  if (!app.ok) {
    return fail(
      'Slack tokens',
      `Slack refused SLACK_APP_TOKEN: ${app.error}`,
      'make a new App-Level Token with the scope connections:write (Slack app page, Basic Information), ' +
        'then run ticket-desk setup'
    )
  }
  const team = bot.result?.team ?? 'your workspace'
  return pass('Slack tokens', `both accepted, workspace ${team}`)
}

export async function checkSlackScopes({ botToken, fetchImpl = fetch }) {
  const bot = await slackCall(fetchImpl, botToken, 'auth.test')
  if (!bot.ok) {
    return fail('Slack scopes', `could not ask Slack: ${bot.error}`, 'fix the Slack tokens first, then run this again')
  }
  const granted = String(bot.scopes ?? '')
    .split(',')
    .map((scope) => scope.trim())
    .filter(Boolean)
  if (granted.length === 0) {
    return fail(
      'Slack scopes',
      'Slack reported no scopes for this token, so the desk cannot tell what it may do',
      're-install the app to the workspace from its Slack app page (Install App), then run this again'
    )
  }
  const missing = REQUIRED_SCOPES.filter((scope) => !granted.includes(scope))
  if (missing.length === 0) {
    return pass('Slack scopes', `all ${REQUIRED_SCOPES.length} present`)
  }
  const detail = [`${missing.length} missing.`, ...missing.map((scope) => `${scope}: ${explainScope(scope)}`)].join(
    '\n      '
  )
  return fail(
    'Slack scopes',
    detail,
    'add them on the Slack app page under OAuth & Permissions -> Bot Token Scopes, then reinstall the app ' +
      'when Slack asks. The tokens stay the same.'
  )
}

const LINEAR_VIEWER = 'query Viewer { viewer { name } }'

/**
 * Jira is three settings that only mean anything together, so they are checked together: by
 * asking Jira whose token it is.
 */
export async function checkJira({ config, needed = true, who = whoAmI, fetchImpl = fetch } = {}) {
  const set = [config?.jiraSite, config?.jiraEmail, config?.jiraApiToken].filter((value) => String(value ?? '').trim())
  const fix =
    'put JIRA_SITE, JIRA_EMAIL and JIRA_API_TOKEN in the env file (the site is an address such as https://example.atlassian.net); ' +
    'make the token at id.atlassian.com: Security -> API tokens'
  if (set.length === 0 && !needed) return pass('Jira', 'not set, and no project reads Jira')
  if (set.length < 3) {
    return fail('Jira', needed ? 'a project reads Jira, but its settings are not all there' : 'only some of its settings are there', fix)
  }
  let auth
  try {
    auth = jiraAuth(config)
  } catch (error) {
    return fail('Jira', error.message.replace(/^ticket-desk: /, ''), fix)
  }
  try {
    const me = await who(auth, { fetchImpl })
    return pass('Jira', `accepted, it is ${me.name || 'an unnamed account'}’s token on ${new URL(auth.site).host}`)
  } catch (error) {
    return fail('Jira', `Jira refused: ${error.message}`, 'check the email is the one the token was made under, or make a new token')
  }
}

/**
 * One Jira project's intake, checked by running the very search the desk will run. Null for a
 * project that does not read Jira, and when Jira is not set up (which `checkJira` already said).
 */
export async function checkJiraHome(project, { jira, search = searchLabelled, fetchImpl = fetch } = {}) {
  const intake = project?.intake ?? {}
  if (intake.kind !== 'jira' || !jira) return null
  const name = `project ${project.id} in Jira`
  try {
    const found = await search(jira, { projectKey: intake.projectKey, label: intake.label, assignee: intake.assignee, fetchImpl })
    const whose = intake.assignee === 'anyone' ? '' : ' and assigned to you'
    return pass(name, `${found.length} open ticket(s) labelled ${intake.label}${whose} in ${intake.projectKey}`)
  } catch (error) {
    return fail(name, error.message, `check the project key ${intake.projectKey} is right and that your account can see it`)
  }
}

export async function checkLinearKey({ apiKey, needed = true, fetchImpl = fetch }) {
  if (!apiKey) {
    if (!needed) return pass('Linear key', 'not set, and no project reads Linear')
    return fail(
      'Linear key',
      'not set, but a project is watching a Linear project',
      'put your Linear personal API key in LINEAR_API_KEY (Linear: Settings -> Security & access -> ' +
        'Personal API keys), or run ticket-desk setup'
    )
  }
  try {
    const response = await fetchImpl('https://api.linear.app/graphql', {
      method: 'POST',
      headers: { authorization: apiKey, 'content-type': 'application/json' },
      body: JSON.stringify({ query: LINEAR_VIEWER }),
    })
    const result = await response.json().catch(() => ({}))
    const name = result?.data?.viewer?.name
    if (response.ok !== true || !name) {
      return fail(
        'Linear key',
        `Linear refused the key: ${result?.errors?.[0]?.message ?? `HTTP ${response.status}`}`,
        'make a new key in Linear: Settings -> Security & access -> Personal API keys, then run ticket-desk setup'
      )
    }
    return pass('Linear key', `accepted, it is ${name}’s key`)
  } catch (error) {
    return fail('Linear key', `could not reach Linear: ${error.message}`, 'check this computer is online, then try again')
  }
}

/**
 * Notes, when they are turned on: the settings are sound, the model server on this computer
 * answers, and it holds the model named. Off is a pass, because notes are optional.
 */
export async function checkNotes({ env = {}, fetchImpl = fetch, statImpl = nodeFs } = {}) {
  const name = 'notes'
  let settings
  try {
    settings = loadNotesSettings(env)
  } catch (error) {
    return fail(name, error.message.replace(/^ticket-desk: /, ''), 'correct the TICKET_NOTES_ settings in the env file, or remove them to turn notes off')
  }
  if (!settings) return pass(name, 'off (set TICKET_NOTES_MODEL to turn typed notes into cards)')
  if (settings.folder) {
    let folder = null
    try {
      folder = statImpl.statSync(settings.folder)
    } catch {
      // reported below
    }
    if (!folder?.isDirectory()) {
      return fail(name, `the notes folder ${settings.folder} does not exist`, `make it (mkdir -p ${settings.folder}), or remove TICKET_NOTES_DIR`)
    }
  }
  let listed
  try {
    const response = await fetchImpl(`${settings.url}/api/tags`, { redirect: 'error', signal: AbortSignal.timeout(10_000) })
    listed = await response.json()
  } catch (error) {
    return fail(name, `the model server at ${settings.url} did not answer (${error.message})`, 'start Ollama on this computer (ollama serve), then try again')
  }
  const names = (Array.isArray(listed?.models) ? listed.models : []).flatMap((model) => [model?.name, model?.model])
  if (!names.includes(settings.model)) {
    return fail(name, `the model server at ${settings.url} does not have ${settings.model}`, `ollama pull ${settings.model}`)
  }
  const where = settings.folder ? `; note files are read from ${settings.folder}` : ''
  return pass(name, `on, using ${settings.model} at ${settings.url}${where}`)
}

/**
 * Is the desk actually running? Every other check can pass on a computer where nothing is
 * listening — the window was closed, WSL was shut down, the service gave up after five failed
 * starts — and the one thing a health check must never do is call that well.
 *
 * The daemon writes `daemon.json` when it starts and removes it when it is asked to stop, so a
 * file naming a process that is gone is a crash, not a running desk.
 */
export function checkDaemon({
  stateDir,
  readFileImpl = nodeFs,
  isAlive = (pid) => {
    try {
      process.kill(pid, 0)
      return true
    } catch (error) {
      // EPERM means it exists and belongs to somebody else, which still counts as alive.
      return error.code === 'EPERM'
    }
  },
  startCommand = 'node bin/ticket-desk.mjs run',
} = {}) {
  const name = 'the desk itself'
  const file = path.join(String(stateDir ?? ''), 'daemon.json')
  let marker
  try {
    marker = JSON.parse(readFileImpl.readFileSync(file, 'utf8'))
  } catch {
    return fail(name, 'it is not running: nothing in Slack will be answered', startCommand)
  }
  const pid = Number(marker?.pid)
  if (!Number.isInteger(pid) || pid <= 0) {
    return fail(name, `${file} does not say which process it is`, startCommand)
  }
  if (!isAlive(pid)) {
    return fail(name, `it stopped without saying so (there is no process ${pid})`, startCommand)
  }
  const since = String(marker?.startedAt ?? '').slice(0, 19).replace('T', ' ')
  return pass(name, `running as process ${pid}${since ? `, since ${since} UTC` : ''}`)
}

/**
 * One project's cloud access, checked by asking AWS who the profile really is.
 *
 * This is the check the whole feature rests on. A session's permission list can refuse named
 * commands, but it cannot tell a read from a write and it never sees a command run from inside
 * a script, so for a project the owner has marked read-only the real boundary is the role the
 * profile assumes. So: is it logged in at all, which role is it, and does that role agree with
 * what projects.json claims? A project claiming read-only whose role does not read as read-only
 * is a failure, not a note — the alternative is a session told it may read anything, holding
 * credentials that can write. An admin project passes with the fact said out loud.
 *
 * Returns a list, empty for a project with no cloud access. `run` reports an exit code rather
 * than throwing on one, as every other command in this file does.
 */
export async function checkAws(project, { run, env } = {}) {
  const aws = project?.aws
  if (!aws?.profile || typeof run !== 'function') return []
  const name = `project ${project.id} cloud access`
  const hint = loginHint(aws.profile)

  // Asked in the environment a session is given — the desk's own credentials taken out — so the
  // answer is about the profile and not about whoever started the desk. See lib/cloud.mjs.
  const result = await tryRun(run, 'aws', identityArgs(aws.profile), { env: withoutAwsCredentials(env) })
  if (!result.found) {
    return [
      fail(
        name,
        `the aws command did not run (${String(result.stderr ?? '').trim() || 'not installed, or not on the PATH'})`,
        'install the AWS CLI (aws --version should answer), then run this again'
      ),
    ]
  }
  if (result.code !== 0) {
    const said = String(result.stderr || result.stdout).trim().split('\n')[0]
    return [fail(name, `profile ${aws.profile} is not usable${said ? `: ${said}` : ''}`, hint)]
  }
  const identity = parseIdentity(result.stdout)
  if (!identity) {
    return [fail(name, `AWS answered for profile ${aws.profile} with something this check could not read`, hint)]
  }
  const role = identity.role || '(an identity with no role name)'
  if (aws.access === 'read-only' && !looksReadOnly(identity.role)) {
    return [
      fail(
        name,
        `profile ${aws.profile} is set as read-only in projects.json, but it assumes ${role}, which does not read as a read-only role. ` +
          'Sessions in this project would be told they may read anything while holding credentials that can write.',
        `point ${aws.profile} at a read-only role, or set access to "admin" for ${project.id} in projects.json so the sessions are told the truth`
      ),
    ]
  }
  if (aws.access === 'admin') {
    return [
      warn(
        name,
        `profile ${aws.profile} assumes ${role}: sessions in this project hold admin credentials and can change the live system. ` +
          'They are told to change nothing without being asked for that exact change, and every deploy command stays refused, but the credentials are real.'
      ),
    ]
  }
  return [pass(name, `profile ${aws.profile} is logged in and assumes ${role}`)]
}

export function checkPlatform({ detectPlatform }) {
  const platform = detectPlatform()
  const names = { linux: 'Linux', wsl: 'Windows, through WSL', darwin: 'macOS (darwin)' }
  if (names[platform]) return pass('this computer', names[platform])
  return fail(
    'this computer',
    `${platform}: the desk has no way to open a window or start itself here`,
    'run the desk on Linux, on Windows inside WSL, or on macOS'
  )
}

/** Checks one project: its folder, its channel, its extra permissions and its MCP file. */
export async function checkProject(
  project,
  {
    botToken,
    botName = '',
    fetchImpl = fetch,
    statImpl = nodeFs,
    buildSessionSettings,
    explainRefusal,
    runsRepoCode,
    run,
  } = {}
) {
  const label = (what) => `project ${project.id} ${what}`
  const checks = []

  const exists = (file) => {
    try {
      statImpl.statSync(file)
      return true
    } catch {
      return false
    }
  }
  if (!exists(project.repoDir)) {
    checks.push(
      fail(
        label('repository'),
        `${project.repoDir} is not there`,
        `clone it to that path, or correct repoDir for ${project.id} in projects.json and restart the desk`
      )
    )
  } else if (project.mode === 'workspace') {
    // A workspace is a folder of repositories, not one itself. Each repository a ticket brings
    // in is checked for the base branch at that moment, by the command that brings it in.
    let names = []
    try {
      names = statImpl.readdirSync(project.repoDir).filter((name) => exists(path.join(project.repoDir, name, '.git')))
    } catch {
      names = []
    }
    if (names.length === 0) {
      checks.push(fail(label('workspace'), `${project.repoDir} holds no git repositories`, `clone the project's repositories into ${project.repoDir}, one folder each`))
    } else {
      checks.push(pass(label('workspace'), `${names.length} repositories in ${project.repoDir}; tickets are kept in ${project.worktreeRoot}`))
    }
  } else if (!exists(path.join(project.repoDir, '.git'))) {
    checks.push(
      fail(
        label('repository'),
        `${project.repoDir} is a folder but not a git checkout`,
        `run git init in ${project.repoDir}, or git clone the project there instead`
      )
    )
  } else {
    checks.push(pass(label('repository'), project.repoDir))
    // A worktree project starts every session from this branch. `main` is only a default, and
    // a project whose trunk is `master`, or that has no commits yet, would otherwise fail for
    // the first time inside Slack, as a raw git error with no fix line.
    if (project.mode !== 'in-place' && typeof run === 'function') {
      const base = String(project.baseBranch ?? 'main')
      const found = await tryRun(run, 'git', ['-C', project.repoDir, 'rev-parse', '--verify', `refs/heads/${base}`])
      if (found.found && found.code === 0) {
        checks.push(pass(label('base branch'), base))
      } else {
        const listed = await tryRun(run, 'git', ['-C', project.repoDir, 'branch', '--format=%(refname:short)'])
        const names = String(listed.stdout ?? '').trim().split('\n').filter(Boolean).join(', ')
        checks.push(
          fail(
            label('base branch'),
            `there is no branch "${base}" in that repository, so no session can be started`,
            `set baseBranch for ${project.id} in projects.json to one of: ${names || '(it has no branches yet — make a first commit)'}`
          )
        )
      }
    }
  }

  if (!project.channelId) {
    checks.push(
      fail(
        label('channel'),
        'no Slack channel yet, so nothing can reach it',
        `in the channel you want, post: link ${project.id}`
      )
    )
  } else {
    const info = await slackCall(fetchImpl, botToken, 'conversations.info', { channel: project.channelId })
    if (!info.ok && info.error === 'missing_scope') {
      // Looking a channel up needs a permission the desk can work without; the scope check
      // above already reports it. Saying the channel is wrong here would send someone hunting.
      checks.push(
        pass(label('channel'), `${project.channelId} — not checked: the Slack app lacks channels:read / groups:read`)
      )
    } else if (!info.ok) {
      checks.push(
        fail(
          label('channel'),
          `Slack could not read ${project.channelId}: ${info.error}`,
          'check the channel id, and that the desk has been invited to it'
        )
      )
    } else if (info.result?.channel?.is_member !== true) {
      // Named from auth.test, not from the manifest: a workspace can hold more than one desk,
      // and "pick Ticket Desk" has no answer when the picker shows two of them.
      const pick = botName ? `pick ${botName}` : "pick this desk's own app (its name is on its Slack app page)"
      checks.push(
        fail(
          label('channel'),
          `${botName || 'the desk'} is not a member of #${info.result?.channel?.name ?? project.channelId}`,
          `in that channel, type /invite and ${pick}`
        )
      )
    } else {
      checks.push(pass(label('channel'), `#${info.result.channel.name ?? project.channelId}`))
    }
  }

  if (typeof buildSessionSettings === 'function') {
    let settings
    try {
      settings = buildSessionSettings(project)
    } catch (error) {
      settings = { rejected: [], error: error.message }
    }
    const rejected = settings?.rejected ?? []
    if (settings?.error) {
      checks.push(fail(label('permissions'), settings.error, `correct ${project.id} in projects.json`))
    } else if (rejected.length > 0) {
      const why = (entry) =>
        typeof explainRefusal === 'function'
          ? `${entry} — ${explainRefusal(entry) ?? 'it reaches something no session may ever do'}`
          : entry
      checks.push(
        fail(
          label('permissions'),
          ['entries asked for and not applied:', ...rejected.map((entry) => why(entry))].join('\n      '),
          `remove them from allow for ${project.id} in projects.json; they can never be granted`
        )
      )
    } else {
      const profile = project.profile ?? 'generic'
      // Said out loud rather than left to be worked out: on these profiles a session may run a
      // file out of the repository, and the deny list is matched against the Bash tool call,
      // not against a child process a test file or a package script starts.
      const caveat =
        typeof runsRepoCode === 'function' && runsRepoCode(profile)
          ? ' — it allows commands that run code from the repository, which the deny list cannot see past'
          : ''
      checks.push(pass(label('permissions'), `profile ${profile}${caveat}`))
    }
  }

  if (project.mcpConfig) {
    const file = path.isAbsolute(project.mcpConfig)
      ? project.mcpConfig
      : path.join(project.repoDir, project.mcpConfig)
    checks.push(
      exists(file)
        ? pass(label('MCP config'), file)
        : fail(
            label('MCP config'),
            `${file} is not there`,
            `create that file, or remove mcpConfig from ${project.id} in projects.json`
          )
    )
  }

  return checks
}

/**
 * Runs every check, prints each one as it is decided, and says whether the desk is well.
 * A check that throws is reported as a failure, never skipped.
 */
/**
 * Can this desk's Linear key see where a project's tickets live? A key limited to other teams
 * raises no error anywhere: the project's tickets simply never arrive. Null when there is
 * nothing to check (no Linear intake, or no key, which has its own check).
 */
export async function checkLinearHome(project, { apiKey, findTeam, findProject, fetchImpl } = {}) {
  const intake = project?.intake ?? { kind: 'none' }
  // Only a project whose tickets live in Linear has a Linear home to check.
  if (!apiKey || !['webhook', 'poll'].includes(intake.kind) || typeof findTeam !== 'function') return null
  const name = `project ${project.id} in Linear`
  const teamKeys = intake.kind === 'poll' ? [intake.teamKey] : (intake.teamKeys ?? [])
  let team = null
  for (const teamKey of teamKeys) {
    try {
      team = await findTeam(apiKey, teamKey, { fetchImpl })
    } catch (error) {
      return fail(
        name,
        `the Linear key cannot see team ${teamKey} (${error.message})`,
        'make a Linear key that covers the teams this desk serves (Linear -> Settings -> Security & access -> Personal API keys -> Team access), put it in the env file as LINEAR_API_KEY, and restart the desk'
      )
    }
  }
  if (intake.kind === 'poll') {
    const found = await findProject(apiKey, { teamId: team.id, name: intake.linearProject }, { fetchImpl })
    if (!found) {
      return fail(
        name,
        `team ${intake.teamKey} has no Linear project called "${intake.linearProject}"`,
        `create a Linear project named exactly "${intake.linearProject}" in that team, or correct linearProject in projects.json`
      )
    }
    return pass(name, `tickets come from the Linear project "${intake.linearProject}" in team ${intake.teamKey}`)
  }
  return pass(name, `tickets come from Linear team ${teamKeys.join(', ')}`)
}

export async function runDoctor({
  config,
  nodeVersion = process.version,
  run,
  statImpl = nodeFs,
  fetchImpl = fetch,
  detectPlatform,
  buildSessionSettings,
  explainRefusal,
  runsRepoCode,
  startCommand,
  isAlive,
  findTeam,
  findProject,
  print = console.log,
} = {}) {
  const projects = Array.isArray(config?.projects) ? config.projects : []
  const needsLinear = projects.some((project) => ['webhook', 'poll'].includes(project.intake?.kind))
  const needsJira = projects.some((project) => project.intake?.kind === 'jira')
  const checks = []

  const record = async (name, produce) => {
    let produced
    try {
      produced = await produce()
    } catch (error) {
      produced = fail(name, error.message, 'this check could not be carried out, so it counts as a failure')
    }
    for (const check of Array.isArray(produced) ? produced : [produced]) {
      checks.push(check)
      print(formatCheck(check))
    }
  }

  await record('Node', () => checkNode(nodeVersion))
  await record('git', () => checkGit({ run }))
  await record('Claude Code', () => checkClaude({ run, claudeBin: config?.claudeBin }))
  await record('this computer', () => checkPlatform({ detectPlatform }))
  await record('env file', () => checkEnvFile({ file: config?.envFile, statImpl }))
  await record('Slack tokens', () =>
    checkSlackTokens({ appToken: config?.appToken, botToken: config?.botToken, fetchImpl })
  )
  await record('Slack scopes', () => checkSlackScopes({ botToken: config?.botToken, fetchImpl }))
  await record('Linear key', () => checkLinearKey({ apiKey: config?.linearApiKey, needed: needsLinear, fetchImpl }))
  await record('Jira', () => checkJira({ config, needed: needsJira, fetchImpl }))
  await record('notes', () => checkNotes({ env: config?.notesEnv ?? {}, fetchImpl, statImpl }))
  await record('the desk itself', () =>
    checkDaemon({ stateDir: config?.stateDir, readFileImpl: statImpl, isAlive, startCommand })
  )
  if (projects.length === 0) {
    await record('projects', () =>
      fail('projects', 'none are configured, so the desk serves nobody', 'run ticket-desk project add')
    )
  }
  // Asked once: every project's /invite line has to name the app it is really looking for,
  // because a workspace can hold two desks whose apps are both called Ticket Desk.
  const identity = config?.botToken ? await slackCall(fetchImpl, config.botToken, 'auth.test') : null
  const botName = identity?.ok ? String(identity.result?.user ?? '') : ''
  for (const project of projects) {
    await record(`project ${project.id}`, () =>
      checkProject(project, {
        botToken: config?.botToken,
        botName,
        fetchImpl,
        statImpl,
        buildSessionSettings,
        explainRefusal,
        runsRepoCode,
        run,
      })
    )
    // Cloud access is checked per project, because the profile and the access level are the
    // project's own. A project with none adds no line at all.
    await record(`project ${project.id} cloud access`, () => checkAws(project, { run }))
    const home = await checkLinearHome(project, { apiKey: config?.linearApiKey, findTeam, findProject, fetchImpl }).catch(
      (error) => fail(`project ${project.id} in Linear`, error.message, 'this check could not be carried out, so it counts as a failure')
    )
    if (home) await record(home.name, () => home)
    let jiraHome = null
    try {
      jiraHome = await checkJiraHome(project, { jira: jiraAuth(config ?? {}), fetchImpl })
    } catch {
      // A bad JIRA_SITE: `checkJira` has already said so, once.
    }
    if (jiraHome) await record(jiraHome.name, () => jiraHome)
  }

  const failed = checks.filter((check) => !check.ok)
  const warned = checks.filter((check) => check.ok && check.warn === true)
  print('')
  print(summaryLine(checks))
  return { checks, failed, warned, ok: failed.length === 0 }
}
