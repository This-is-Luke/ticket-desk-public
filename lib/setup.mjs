/**
 * The setup wizard, and the pure pieces it is built from.
 *
 * Everything here is written so a person who has never seen this repository can get a desk
 * running by answering questions. The pure functions (manifest link, token shapes, the two
 * file writers) are separate from the asking so they can be tested without a terminal, and
 * so a failed answer never leaves a half-written file behind.
 */

import nodeFs from 'node:fs'
import path from 'node:path'
import process from 'node:process'

export const APP_NAME = 'Ticket Desk'
const MANIFEST_LINK_PREFIX = 'https://api.slack.com/apps?new_app=1&manifest_yaml='

/** The Slack page that creates an app from a manifest, with the manifest already in the box. */
export function manifestLink(manifestYaml) {
  if (typeof manifestYaml !== 'string' || !manifestYaml.trim()) {
    throw new Error('setup: the Slack manifest is empty — cannot build the create-app link')
  }
  return `${MANIFEST_LINK_PREFIX}${encodeURIComponent(manifestYaml)}`
}

const DESK_LABEL = /^[A-Za-z0-9 ()._-]{1,35}$/

/**
 * The manifest with this desk's own name in it. Each person needs their own Slack app, so a
 * workspace can hold several: with the same name in all of them, `/invite` offers two
 * identical entries and no instruction can say which one to pick.
 */
export function nameManifest(manifestYaml, label) {
  const name = String(label ?? '').trim()
  if (!name || name === APP_NAME) return String(manifestYaml)
  if (!DESK_LABEL.test(name)) {
    throw new Error(
      `setup: "${name}" cannot be a Slack app name here. Use letters, numbers, spaces and ( ) . _ - only, up to 35 characters.`
    )
  }
  return String(manifestYaml)
    .replace(/^(\s*name:\s*).*$/m, `$1${name}`)
    .replace(/^(\s*display_name:\s*).*$/m, `$1${name}`)
}

/** The manifest back out of such a link. Used to prove the link we print is the manifest we have. */
export function manifestFromLink(link) {
  const text = String(link ?? '')
  if (!text.startsWith(MANIFEST_LINK_PREFIX)) {
    throw new Error('setup: that is not a manifest_yaml create-app link')
  }
  return decodeURIComponent(text.slice(MANIFEST_LINK_PREFIX.length))
}

export const TOKEN_SHAPES = {
  slackApp: {
    prefix: 'xapp-',
    label: 'Slack app-level token',
    where: 'the Slack app page: Basic Information -> App-Level Tokens (scope connections:write)',
  },
  slackBot: {
    prefix: 'xoxb-',
    label: 'Slack bot token',
    where: 'the Slack app page: OAuth & Permissions -> Bot User OAuth Token',
  },
  linear: {
    prefix: 'lin_api_',
    label: 'Linear personal API key',
    where: 'Linear: Settings -> Security & access -> Personal API keys',
  },
}

/**
 * Is this the right kind of token, by its shape alone? Cheap, and it catches the common
 * mistake of pasting the two Slack tokens into each other's box. The reason never contains
 * the value, because the reason is printed.
 */
export function checkTokenShape(kind, value) {
  const shape = TOKEN_SHAPES[kind]
  if (!shape) throw new Error(`setup: no token shape is known for "${kind}"`)
  const token = String(value ?? '').trim()
  if (!token) return { ok: false, reason: `nothing was entered. Copy the ${shape.label} from ${shape.where}.` }
  if (!token.startsWith(shape.prefix)) {
    return { ok: false, reason: `a ${shape.label} starts with "${shape.prefix}". Copy it from ${shape.where}.` }
  }
  if (token.length < shape.prefix.length + 8) {
    return { ok: false, reason: `that looks cut short. Copy the whole ${shape.label} from ${shape.where}.` }
  }
  if (/\s/.test(token)) {
    return { ok: false, reason: `that has a space in it. Copy the whole ${shape.label} again, with nothing else.` }
  }
  return { ok: true, token }
}

/** A secret as it may be shown back: the last four characters, nothing else. */
export function maskSecret(value) {
  const token = String(value ?? '').trim()
  if (token.length < 8) return '**** (too short to show)'
  return `****${token.slice(-4)}`
}

const ENV_SETTINGS = [
  {
    key: 'SLACK_APP_TOKEN',
    required: true,
    comment: 'Slack app-level token (Basic Information -> App-Level Tokens, scope connections:write)',
  },
  { key: 'SLACK_BOT_TOKEN', required: true, comment: 'Slack bot token (OAuth & Permissions)' },
  {
    key: 'SLACK_ALLOWED_USER_IDS',
    required: true,
    comment: 'Slack members allowed to start work when a project names no approvers of its own',
  },
  { key: 'LINEAR_API_KEY', comment: 'Linear personal API key. Without it no ticket is read and no file is fetched.' },
  { key: 'TICKET_PROJECTS_FILE', comment: 'Where the list of projects lives' },
  { key: 'TICKET_STATE_DIR', comment: 'Sessions, logs and records are kept here' },
  { key: 'TICKET_POLL_SECONDS', comment: 'How often Linear is checked for new tickets (minimum 10)' },
  { key: 'TICKET_CLAUDE_BIN', comment: 'Full path to the claude command, if it is not on the PATH' },
  { key: 'TICKET_CLAUDE_MODEL', comment: 'Empty means your usual model' },
  { key: 'TICKET_OPEN_TERMINAL', comment: 'Set to 1 to pop a window that follows each session' },
  { key: 'TICKET_MAX_CONCURRENT', comment: 'How many sessions may run at once' },
  { key: 'TICKET_RUN_TIMEOUT_MINUTES', comment: 'How long one turn may run before it is stopped' },
  { key: 'TICKET_ARCHIVE_DIR', comment: 'Where the record of each closed session is kept' },
  { key: 'TICKET_ATTACHMENT_MAX_MB', comment: 'Largest single attached file this PC will fetch' },
  { key: 'TICKET_ATTACHMENT_DAY_MAX_MB', comment: 'Most one project may copy here in a day, across all its tickets' },
  { key: 'TICKET_HEARTBEAT_URL', comment: 'Optional: lets a new ticket say this PC is off. Set both or neither.' },
  { key: 'TICKET_HEARTBEAT_SECRET', comment: 'The secret the address above expects' },
  { key: 'TICKET_HEARTBEAT_SECONDS', comment: 'How often this PC reports in' },
  // Kept so an env file written before projects.json existed can be read and written back
  // unchanged. A desk with a projects file ignores all four.
  { key: 'SLACK_CHANNEL_ID', comment: 'Older desks only: the one channel, when there is no projects file' },
  { key: 'TICKET_REPO_DIR', comment: 'Older desks only: the one repository' },
  { key: 'TICKET_WORKTREE_ROOT', comment: 'Older desks only: where its copies are kept' },
  { key: 'TICKET_BASE_BRANCH', comment: 'Older desks only: the branch those copies start from' },
]

const ENV_KEYS = new Set(ENV_SETTINGS.map((setting) => setting.key))

/**
 * The text of the env file. systemd reads this file literally, so a value may not contain a
 * newline and a comment may not share a line with a value.
 */
export function renderEnvFile(values = {}) {
  const resolved = new Map()
  for (const [key, raw] of Object.entries(values)) {
    if (!ENV_KEYS.has(key)) {
      throw new Error(`setup: ${key} is not a setting this desk understands — check the spelling`)
    }
    const value = Array.isArray(raw) ? raw.join(',') : String(raw ?? '')
    if (/[\n\r]/.test(value)) {
      throw new Error(`setup: ${key} contains a newline; the env file would be read as another setting`)
    }
    if (value.trim()) resolved.set(key, value.trim())
  }
  for (const setting of ENV_SETTINGS) {
    if (setting.required && !resolved.has(setting.key)) {
      throw new Error(`setup: ${setting.key} is required — the desk refuses to start without it`)
    }
  }

  const lines = [
    `# ${APP_NAME} settings. Secrets live here and nowhere else.`,
    '# This file is read literally: keep comments on their own lines, never after a value.',
    '',
  ]
  for (const setting of ENV_SETTINGS) {
    if (!resolved.has(setting.key)) continue
    lines.push(`# ${setting.comment}`)
    lines.push(`${setting.key}=${resolved.get(setting.key)}`)
    lines.push('')
  }
  return `${lines.join('\n').trimEnd()}\n`
}

/**
 * Reads an env file the same way the service does: one KEY=value per line, comments on their
 * own lines, no shell expansion. Used so the command line sees what the running desk sees,
 * and so setup can leave an answer that is already on file alone.
 */
export function parseEnvFile(text) {
  const values = {}
  for (const line of String(text ?? '').split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const at = trimmed.indexOf('=')
    if (at <= 0) continue
    const key = trimmed.slice(0, at).trim()
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue
    let value = trimmed.slice(at + 1).trim()
    if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
      value = value.slice(1, -1)
    }
    values[key] = value
  }
  return values
}

/** Writes `text` beside `file` and moves it into place, so nobody can read half a file. */
function writeAtomically({ file, text, mode, fsImpl }) {
  const temp = `${file}.tmp-${process.pid}`
  fsImpl.mkdirSync(path.dirname(file), { recursive: true })
  try {
    fsImpl.writeFileSync(temp, text, mode === undefined ? undefined : { mode })
    if (mode !== undefined) {
      fsImpl.chmodSync(temp, mode)
      const onDisk = fsImpl.statSync(temp).mode & 0o777
      if (onDisk !== mode) {
        throw new Error(
          `setup: ${file} could not be made readable only by you (wanted ${mode.toString(8)}, got ${onDisk.toString(8)}). ` +
            'Keep the file on the Linux file system, not under /mnt/c, and run setup again.'
        )
      }
    }
    fsImpl.renameSync(temp, file)
  } catch (error) {
    try {
      fsImpl.rmSync(temp, { force: true })
    } catch {
      // nothing to clean up
    }
    if (/operation not permitted|EPERM/i.test(error.message) && mode !== undefined) {
      throw new Error(
        `setup: ${file} could not be given mode 600 (${error.message}). The env file holds your tokens, ` +
          'so setup stops here rather than leave it readable by others.'
      )
    }
    throw error
  }
  return { file, mode }
}

/** Writes the env file, owner-only. Refuses to continue if that mode cannot be set. */
export function writeEnvFile({ file, values, fsImpl = nodeFs }) {
  const text = renderEnvFile(values)
  return writeAtomically({ file, text, mode: 0o600, fsImpl })
}

/**
 * Writes projects.json, but only after the real validator has accepted exactly the array that
 * is about to be written. A projects file the daemon would refuse to load is worse than none.
 */
export function writeProjectsFile({ file, projects, fsImpl = nodeFs, validateProjects, profileNames }) {
  if (typeof validateProjects !== 'function') {
    throw new Error('setup: writeProjectsFile needs validateProjects from lib/projects.mjs')
  }
  const body = { projects: Array.isArray(projects) ? projects : [] }
  const text = `${JSON.stringify(body, null, 2)}\n`
  validateProjects(JSON.parse(text).projects, { profileNames })
  writeAtomically({ file, text, fsImpl })
  return { file, count: body.projects.length }
}

const TEAM_KEY = /^[A-Z][A-Z0-9]{0,9}$/
const CHANNEL_ID = /^[CG][A-Z0-9]{6,}$/

function slugify(name) {
  const slug = String(name)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 31)
  const withLetter = /^[a-z]/.test(slug) ? slug : `p-${slug}`.slice(0, 31)
  return withLetter.replace(/-+$/, '')
}

/**
 * One project, from the answers the wizard collected. Only the keys the contract allows are
 * emitted: an unknown key in projects.json is an error, which is what keeps a typo from
 * quietly turning a safeguard off.
 */
export function buildProject(answers = {}) {
  const name = String(answers.name ?? '').trim()
  if (!name) throw new Error('setup: the project needs a name')
  const repoDir = String(answers.repoDir ?? '').trim()
  if (!repoDir || !path.isAbsolute(repoDir)) {
    throw new Error(`setup: the repository path must be absolute, for example /home/you/dev/${slugify(name)}`)
  }
  const mode = String(answers.mode ?? 'worktree').trim()
  if (mode !== 'worktree' && mode !== 'in-place') {
    throw new Error(`setup: mode must be "worktree" or "in-place", not "${mode}"`)
  }
  const channelId = String(answers.channelId ?? '').trim()
  if (channelId && !CHANNEL_ID.test(channelId)) {
    throw new Error(`setup: "${channelId}" is not a Slack channel id (they look like C0123ABCD)`)
  }

  const project = {
    id: String(answers.id ?? '').trim() || slugify(name),
    name,
    channelId: channelId || null,
    repoDir,
    mode,
  }
  if (mode === 'worktree') {
    const worktreeRoot = String(answers.worktreeRoot ?? '').trim()
    if (!worktreeRoot || !path.isAbsolute(worktreeRoot)) {
      throw new Error('setup: worktree mode needs an absolute worktreeRoot, a folder where branches are checked out')
    }
    project.worktreeRoot = worktreeRoot
    project.baseBranch = String(answers.baseBranch ?? '').trim() || 'main'
  }

  const teamKey = String(answers.teamKey ?? '').trim().toUpperCase()
  const linearProject = String(answers.linearProject ?? '').trim()
  const teamKeys = (Array.isArray(answers.teamKeys) ? answers.teamKeys : [])
    .map((key) => String(key).trim().toUpperCase())
    .filter(Boolean)
  if (teamKey || linearProject) {
    if (!TEAM_KEY.test(teamKey)) {
      throw new Error(`setup: "${teamKey}" is not a Linear team key (they look like DT, up to ten characters)`)
    }
    if (!linearProject) throw new Error('setup: a Linear team key also needs the name of the Linear project')
    project.intake = { kind: 'poll', teamKey, linearProject }
  } else if (teamKeys.length > 0) {
    for (const key of teamKeys) {
      if (!TEAM_KEY.test(key)) throw new Error(`setup: "${key}" is not a Linear team key`)
    }
    project.intake = { kind: 'webhook', teamKeys }
  } else {
    project.intake = { kind: 'none' }
  }

  project.profile = String(answers.profile ?? '').trim() || 'generic'
  const approvers = (Array.isArray(answers.approvers) ? answers.approvers : [])
    .map((id) => String(id).trim())
    .filter(Boolean)
  if (approvers.length > 0) project.approvers = approvers
  if (answers.release === true) project.release = true
  if (answers.notifyRequester === false) project.notifyRequester = false
  return project
}

const SLACK_USER_ID = /^[UW][A-Z0-9]{6,}$/

/**
 * The channel id out of whatever was pasted. Slack's own interface does not put the id in
 * front of anybody, so what arrives here is as often a link or a #name: a link carries the id
 * and is read, a #name does not and is refused with the two clicks that find it.
 */
export function readChannelId(typed) {
  const text = String(typed ?? '').trim()
  if (CHANNEL_ID.test(text)) return text
  const inLink = /\b([CG][A-Z0-9]{6,})\b/.exec(text)
  return inLink ? inLink[1] : null
}

/**
 * The projects already on file. Setup can be re-run — every document says so — and the file may
 * hold projects added since, so it is read before anything is written over it. A file that is
 * there but cannot be read stops setup rather than being replaced.
 */
export function readProjects({ file, fsImpl = nodeFs }) {
  let text
  try {
    text = fsImpl.readFileSync(file, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw new Error(`setup: ${file} cannot be read (${error.code ?? error.message}), so setup will not replace it`)
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new Error(
      `setup: ${file} is not valid JSON (${error.message}). Correct it, or move it aside, then run setup again.`
    )
  }
  if (!Array.isArray(parsed?.projects)) {
    throw new Error(`setup: ${file} holds no "projects" array. Correct it, or move it aside, then run setup again.`)
  }
  return parsed.projects
}

/**
 * The newest message written by a person, from `conversations.history` (newest first). Used by
 * the wizard to learn the approver's own Slack id: there is no way to type it in by hand.
 */
export function pickApprover(messages = [], { botUserId } = {}) {
  for (const message of messages) {
    if (!message || message.bot_id || message.subtype) continue
    const userId = String(message.user ?? '')
    if (!SLACK_USER_ID.test(userId) || userId === botUserId) continue
    return { userId, ts: String(message.ts ?? '') }
  }
  return null
}

/* ------------------------------------------------------------------ the wizard itself */

const SLACK_STEPS = [
  'Press the green "Create" button on the page that opens. It already holds this desk’s settings.',
  'On the app’s page, open "Install App" in the left menu and press "Install to Workspace", then "Allow".',
  'Open "Basic Information", scroll to "App-Level Tokens", press "Generate Token and Scopes", ' +
    'name it anything, add the scope connections:write, and generate it.',
  // Before the next step, not after it: nothing here can read a channel the desk is not in.
  'In Slack, open the channel this desk will watch, type /invite, and pick the app you just made.',
]

async function askToken({ io, kind, verify, existing }) {
  const shape = TOKEN_SHAPES[kind]
  if (existing) {
    const already = await verify(existing)
    if (already.ok) {
      io.print(`  ${shape.label}: already set (ends ${maskSecret(existing)}) and working. Leaving it alone.`)
      return existing
    }
    io.print(`  ${shape.label}: the one on file no longer works (${already.reason}). Asking for it again.`)
  }
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const typed = await io.askHidden(`  Paste the ${shape.label} (from ${shape.where}): `)
    const shaped = checkTokenShape(kind, typed)
    if (!shaped.ok) {
      io.print(`  That does not look right: ${shaped.reason}`)
      continue
    }
    const checked = await verify(shaped.token)
    if (checked.ok) {
      io.print(`  Thank you. ${shape.label} ending ${maskSecret(shaped.token)} works.`)
      return shaped.token
    }
    io.print(`  Slack and Linear are the judges of this, and it was refused: ${checked.reason}`)
  }
  throw new Error(`setup: the ${shape.label} was not accepted after three tries. Nothing has been written.`)
}

/**
 * Which channel the desk will watch. Offers the channels the desk can already see, because
 * Slack shows a channel id nowhere obvious and the scopes to list them are already granted.
 */
async function askChannel({ io, slack, botToken }) {
  let listed = []
  try {
    listed = (await slack.channels?.(botToken)) ?? []
  } catch (error) {
    io.print(`  (I could not list your channels: ${error.message})`)
  }
  if (listed.length > 0) {
    io.print('  Channels this desk can see:')
    listed.forEach((channel, index) => io.print(`    ${index + 1}. #${channel.name} (${channel.id})`))
  } else {
    io.print('  To find a channel id: open the channel in Slack, click its name, and copy the')
    io.print('  Channel ID from the bottom of the About tab.')
  }
  const question =
    listed.length > 0
      ? '  The channel this desk will watch — a number from that list, or an id: '
      : '  The Slack channel this desk will watch (its id, like C0123ABCD): '
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const typed = (await io.ask(question)).trim()
    const picked = listed[Number(typed) - 1]
    if (picked) return picked.id
    const id = readChannelId(typed)
    if (id) return id
    io.print('  That is not a channel id. They look like C0123ABCD; a #name will not do.')
  }
  throw new Error('setup: no Slack channel was given. Nothing has been written.')
}

/**
 * The owner's own Slack member id: either detected from a message they post, or pasted. It
 * decides who may start work on this computer, so it is never guessed.
 */
async function askApprover({ io, slack, botToken, channelId }) {
  io.print('  Now your own Slack member id: it decides who may start work on this computer.')
  io.print('  Either post any message in that channel and press Enter, or paste the id.')
  io.print('  (In Slack: your avatar -> Profile -> the three dots -> Copy member ID.)')
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    const typed = (await io.ask('  Press Enter once you have posted it, or paste your member id: ')).trim()
    if (SLACK_USER_ID.test(typed)) return typed
    if (typed) {
      io.print(`  That is not a Slack member id (they look like U0123ABCD).`)
      continue
    }
    let messages
    try {
      messages = await slack.history(botToken, channelId)
    } catch (error) {
      // The commonest reason by far: the desk has not been invited to the channel yet. Said
      // plainly, and asked again, rather than ending the run with every token unsaved.
      io.print(`  I cannot read that channel yet: ${error.message}`)
      io.print('  In Slack, open that channel, type /invite and pick this desk’s app. Then press Enter again.')
      continue
    }
    const found = pickApprover(messages, { botUserId: await slack.botUserId(botToken) })
    if (!found) {
      io.print('  No message from a person yet in that channel. Post one and press Enter again.')
      continue
    }
    if (await io.confirm(`  The newest message there is from ${found.userId}. Is that you? `)) return found.userId
  }
  throw new Error(
    'setup: could not work out your Slack member id. Run setup again and paste it instead: in Slack, ' +
      'your avatar -> Profile -> the three dots -> Copy member ID. Nothing has been written.'
  )
}

/**
 * Walks a new owner through a working desk. Every step can be re-run: anything already on
 * file and still working is reported and not asked again.
 *
 * Injected: `io` (print / ask / askHidden / confirm), `verifiers` (live token checks),
 * `slack` (history + channel lookups), `writeFiles`, `installService` and `doctor`.
 */
export async function runSetup({
  io,
  paths,
  existingEnv = {},
  manifestYaml,
  verifiers,
  slack,
  profileNames = ['generic'],
  validateProjects,
  installService,
  runDoctor,
  fsImpl = nodeFs,
}) {
  io.print(`${APP_NAME} setup`)
  io.print('')
  io.print('This will, in order:')
  io.print('  1. open a page that creates your own Slack app, and ask you to invite it to a channel')
  io.print('  2. take the two Slack tokens and your Linear key, and check each one works')
  io.print('  3. learn your Slack member id from a message you post')
  io.print('  4. add your first project (one repository, one Slack channel)')
  io.print(`  5. write ${paths.envFile} (readable only by you) and ${paths.projectsFile}`)
  io.print('  6. start the desk whenever you log in, and finish with a health check')
  io.print('')
  io.print('Nothing runs on this computer until you ask for it in Slack. You can stop at any')
  io.print('question with Ctrl+C and run this again; answers already on file are kept.')
  io.print('')

  io.print('Step 1 of 6 - your own Slack app')
  io.print('Each person running a desk needs their own Slack app. If somebody in your workspace')
  io.print('already runs one, give yours a different name now, or the two are impossible to tell')
  io.print('apart when you invite one into a channel.')
  const label = (await io.ask(`  A name for your Slack app [${APP_NAME}]: `)).trim() || APP_NAME
  io.print('')
  io.print('Open this link in your browser. It fills Slack’s "create from a manifest" page in for you:')
  io.print('')
  io.print(manifestLink(nameManifest(manifestYaml, label)))
  io.print('')
  SLACK_STEPS.forEach((step, index) => io.print(`  ${index + 1}. ${step}`))
  io.print('')
  io.print('Those four are the only Slack steps nobody can do for you.')
  await io.ask('Press Enter when the app is installed and invited. ')

  io.print('')
  io.print('Step 2 of 6 - the keys')
  const appToken = await askToken({
    io,
    kind: 'slackApp',
    verify: verifiers.slackApp,
    existing: existingEnv.SLACK_APP_TOKEN,
  })
  const botToken = await askToken({
    io,
    kind: 'slackBot',
    verify: verifiers.slackBot,
    existing: existingEnv.SLACK_BOT_TOKEN,
  })
  io.print('  The Linear key lets the desk read tickets and the files attached to them.')
  const linearKey = await askToken({
    io,
    kind: 'linear',
    verify: verifiers.linear,
    existing: existingEnv.LINEAR_API_KEY,
  })

  io.print('')
  io.print('Step 3 of 6 - which Slack member is you')
  let approvers = String(existingEnv.SLACK_ALLOWED_USER_IDS ?? '')
    .split(',')
    .map((id) => id.trim())
    .filter((id) => SLACK_USER_ID.test(id))
  // Remembered so the next step can offer it rather than ask for the same id twice.
  let channelId = ''
  if (approvers.length > 0) {
    io.print(`  Already on file: ${approvers.join(', ')}. Leaving it alone.`)
  } else {
    channelId = await askChannel({ io, slack, botToken })
    approvers = [await askApprover({ io, slack, botToken, channelId })]
    io.print(`  Good: ${approvers[0]} may start work. Nobody else can.`)
  }

  io.print('')
  io.print('Step 4 of 6 - your first project')
  // Read before anything is written: every document says setup is safe to re-run, and by then
  // the file may describe projects added since with `ticket-desk project add`.
  const existing = readProjects({ file: paths.projectsFile, fsImpl })
  let project = null
  if (existing.length > 0) {
    io.print(`  ${paths.projectsFile} already describes ${existing.length} project(s):`)
    for (const item of existing) io.print(`    ${item?.id} — ${item?.repoDir}`)
    io.print('  Leaving them exactly as they are. To add another: ticket-desk project add')
  } else {
    const answers = {
      name: (await io.ask('  A name for it, as people will say it (for example Dawn Maps): ')).trim(),
      repoDir: (await io.ask('  The full path of its folder on this computer: ')).trim(),
      mode: (await io.ask('  Work in a separate copy per ticket, or in the folder itself? [worktree/in-place] ')).trim() ||
        'worktree',
    }
    if (answers.mode === 'worktree') {
      answers.worktreeRoot = (await io.ask('  A folder to keep those copies in: ')).trim()
      answers.baseBranch = (await io.ask('  The branch to start them from [main]: ')).trim() || 'main'
    }
    answers.profile = (
      await io.ask(`  Which permission profile? [${profileNames.join('/')}] (generic is the careful one) `)
    ).trim() || 'generic'
    answers.channelId =
      (
        await io.ask(
          channelId
            ? `  Its Slack channel id [${channelId}]: `
            : '  Its Slack channel id, or leave empty to link it later: '
        )
      ).trim() || channelId
    answers.teamKey = (await io.ask('  Its Linear team key, or empty for none (for example DT): ')).trim()
    if (answers.teamKey) {
      answers.linearProject = (await io.ask('  The name of the Linear project to watch: ')).trim()
    }
    project = buildProject(answers)
    io.print(`  Project "${project.name}" (${project.id}) reads ${project.intake.kind === 'none' ? 'no Linear project' : project.intake.kind}.`)
  }

  io.print('')
  io.print('Step 5 of 6 - writing it down')
  const kept = Object.fromEntries(Object.entries(existingEnv).filter(([key]) => ENV_KEYS.has(key)))
  const written = writeEnvFile({
    file: paths.envFile,
    values: {
      ...kept,
      SLACK_APP_TOKEN: appToken,
      SLACK_BOT_TOKEN: botToken,
      SLACK_ALLOWED_USER_IDS: approvers,
      LINEAR_API_KEY: linearKey,
      TICKET_PROJECTS_FILE: paths.projectsFile,
      TICKET_STATE_DIR: paths.stateDir,
    },
    fsImpl,
  })
  io.print(`  ${written.file} written, readable only by you.`)
  const projectsResult = writeProjectsFile({
    file: paths.projectsFile,
    // Added to what is already there, never over it.
    projects: project ? [...existing.filter((item) => item?.id !== project.id), project] : existing,
    fsImpl,
    validateProjects,
    profileNames,
  })
  io.print(
    `  ${projectsResult.file} written with ${projectsResult.count} project(s). It holds no secrets.`
  )

  io.print('')
  io.print('Step 6 of 6 - starting on its own, and the health check')
  // A failure here leaves a configured desk that does not start by itself, which is worth
  // saying and carrying on from: the health check below is what reports where things stand.
  try {
    const service = await installService()
    io.print(`  ${service.message}`)
  } catch (error) {
    io.print(`  The desk could not be set to start on its own: ${error.message}`)
    io.print('  Everything else is in place. Start it by hand with: node bin/ticket-desk.mjs run')
    io.print('  (or run `ticket-desk service install` again from a Windows Terminal window).')
  }
  io.print('')
  const health = await runDoctor()
  io.print('')
  if (health.ok) {
    io.print('Everything checks out. Say something in the channel and the desk will answer.')
  } else {
    io.print('Setup finished, but the health check found problems. Each line above says how to fix it.')
    io.print('If a line makes no sense, send the whole of this output to whoever asked you to set this up.')
  }
  return {
    ok: health.ok,
    project,
    projects: projectsResult.count,
    envFile: written.file,
    projectsFile: projectsResult.file,
  }
}
