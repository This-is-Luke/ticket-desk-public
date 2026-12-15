import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadNotesSettings } from './notes.mjs'
import { loadProjects } from './projects.mjs'

export { isValidIdentifier } from './projects.mjs'

/**
 * lib/profile.mjs is the authority for the profile names; this list is the default passed to
 * the registry so config.mjs does not depend on it. test/projects.test.mjs asserts they match.
 */
export const DEFAULT_PROFILE_NAMES = ['generic', 'node-web', 'unreal']

const MIN_POLL_SECONDS = 10

/**
 * Every variable the desk's env file keeps a secret in. Invariant 5: nothing the desk starts
 * sees any of them. One list, so a secret added to the env file is blanked by default rather
 * than by somebody remembering to add it in two more places.
 */
export const SECRET_ENV_KEYS = Object.freeze([
  'SLACK_APP_TOKEN',
  'SLACK_BOT_TOKEN',
  'LINEAR_API_KEY',
  'JIRA_API_TOKEN',
  'TICKET_HEARTBEAT_SECRET',
])

/**
 * Git hooks live in the repository, and `git commit` is allowed on every profile — so for a
 * project worked on in place, where `.git/hooks` sits inside the folder the session itself
 * edits, a committed hook would run whatever it liked, with the session deny list never
 * consulted. These three variables are git's own way of saying "there are no hooks here".
 *
 * A project that relies on a pre-commit hook does not get it. That is the trade, and it is
 * stated in docs/design.md: the approver reads the work before it goes anywhere.
 */
const NO_GIT_HOOKS = {
  GIT_CONFIG_COUNT: '1',
  GIT_CONFIG_KEY_0: 'core.hooksPath',
  GIT_CONFIG_VALUE_0: '/dev/null',
}

/**
 * This process's environment as a session gets it: every secret blanked, and repository git
 * hooks turned off. Blanked rather than deleted, so a child that reads one finds an empty
 * value instead of falling back to its own default.
 */
export function withoutSecrets(env = process.env) {
  const copy = { ...env, ...NO_GIT_HOOKS }
  for (const key of SECRET_ENV_KEYS) copy[key] = ''
  return copy
}

function required(env, name) {
  const value = String(env[name] ?? '').trim()
  if (!value) throw new Error(`ticket-desk: ${name} is required — refusing to start`)
  return value
}

function positiveInt(env, name, fallback) {
  const value = Number.parseInt(env[name] ?? '', 10)
  return Number.isInteger(value) && value > 0 ? value : fallback
}

/** Reads the daemon's configuration. Anything missing is fatal: no defaults for who may trigger work. */
export function loadConfig(env = process.env) {
  const appToken = required(env, 'SLACK_APP_TOKEN')
  if (!appToken.startsWith('xapp-')) {
    throw new Error('ticket-desk: SLACK_APP_TOKEN must be an app-level token (xapp-…)')
  }
  const botToken = required(env, 'SLACK_BOT_TOKEN')
  if (!botToken.startsWith('xoxb-')) {
    throw new Error('ticket-desk: SLACK_BOT_TOKEN must be a bot token (xoxb-…)')
  }
  const allowedUserIds = required(env, 'SLACK_ALLOWED_USER_IDS')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean)

  // The heartbeat is all or nothing: half a setting would look configured and never report in.
  const heartbeatUrl = String(env.TICKET_HEARTBEAT_URL ?? '').trim()
  const heartbeatSecret = String(env.TICKET_HEARTBEAT_SECRET ?? '').trim()
  if (heartbeatUrl && !heartbeatSecret) {
    throw new Error('ticket-desk: TICKET_HEARTBEAT_SECRET is required when TICKET_HEARTBEAT_URL is set')
  }
  if (heartbeatSecret && !heartbeatUrl) {
    throw new Error('ticket-desk: TICKET_HEARTBEAT_URL is required when TICKET_HEARTBEAT_SECRET is set')
  }
  if (heartbeatUrl && !heartbeatUrl.startsWith('https://')) {
    throw new Error('ticket-desk: TICKET_HEARTBEAT_URL must be an https address')
  }

  // No projects file means a WindowShop-era desk: its env variables describe the one project,
  // and they are required. With a projects file they are not read at all.
  const projectsFile =
    String(env.TICKET_PROJECTS_FILE ?? '').trim() ||
    path.join(os.homedir(), '.config/ticket-desk/projects.json')
  const legacy = !fs.existsSync(projectsFile)
  const legacyEnv = legacy
    ? {
        SLACK_CHANNEL_ID: required(env, 'SLACK_CHANNEL_ID'),
        TICKET_REPO_DIR: required(env, 'TICKET_REPO_DIR'),
        TICKET_WORKTREE_ROOT: required(env, 'TICKET_WORKTREE_ROOT'),
        TICKET_BASE_BRANCH: String(env.TICKET_BASE_BRANCH ?? '').trim(),
        TICKET_TEAM_KEYS: String(env.TICKET_TEAM_KEYS ?? '').trim(),
      }
    : {}

  // A legacy desk keeps its old state folder: moving it would orphan its open sessions.
  const stateDir =
    String(env.TICKET_STATE_DIR ?? '').trim() ||
    path.join(
      os.homedir(),
      legacy ? '.local/state/windowshop-ticket-desk' : '.local/state/ticket-desk'
    )

  const legacyFields = legacy
    ? {
        channelId: legacyEnv.SLACK_CHANNEL_ID,
        repoDir: legacyEnv.TICKET_REPO_DIR,
        worktreeRoot: legacyEnv.TICKET_WORKTREE_ROOT,
        baseBranch: legacyEnv.TICKET_BASE_BRANCH || 'main',
      }
    : {}

  return {
    appToken,
    botToken,
    allowedUserIds,
    ...legacyFields,
    projectsFile,
    projects: loadProjects({
      file: projectsFile,
      legacyEnv,
      profileNames: DEFAULT_PROFILE_NAMES,
    }),
    pollSeconds: Math.max(MIN_POLL_SECONDS, positiveInt(env, 'TICKET_POLL_SECONDS', 30)),
    linearApiKey: String(env.LINEAR_API_KEY ?? '').trim(),
    // All three or Jira is off; lib/jira.mjs checks the site is a plain https address.
    jiraSite: String(env.JIRA_SITE ?? '').trim(),
    jiraEmail: String(env.JIRA_EMAIL ?? '').trim(),
    jiraApiToken: String(env.JIRA_API_TOKEN ?? '').trim(),
    model: String(env.TICKET_CLAUDE_MODEL ?? '').trim(),
    claudeBin: String(env.TICKET_CLAUDE_BIN ?? '').trim() || 'claude',
    stateDir,
    archiveDir: String(env.TICKET_ARCHIVE_DIR ?? '').trim() || path.join(stateDir, 'archive'),
    maxConcurrent: positiveInt(env, 'TICKET_MAX_CONCURRENT', 2),
    runTimeoutMinutes: positiveInt(env, 'TICKET_RUN_TIMEOUT_MINUTES', 45),
    openTerminal: String(env.TICKET_OPEN_TERMINAL ?? '').trim() === '1',
    heartbeatUrl,
    heartbeatSecret,
    heartbeatSeconds: positiveInt(env, 'TICKET_HEARTBEAT_SECONDS', 60),
    attachmentMaxBytes: positiveInt(env, 'TICKET_ATTACHMENT_MAX_MB', 25) * 1024 * 1024,
    // A card is posted, and its files fetched and uploaded, without anybody acting: the Linear
    // door is open to the whole workspace. This is the most one project's tickets may put on
    // this computer in a day, so a flood of attachments cannot fill the owner's home folder.
    attachmentDayMaxBytes: positiveInt(env, 'TICKET_ATTACHMENT_DAY_MAX_MB', 500) * 1024 * 1024,
    // Null unless TICKET_NOTES_MODEL is set. A model address off this computer throws here, so
    // the desk refuses to start rather than send a note anywhere else (lib/notes.mjs).
    notes: loadNotesSettings(env),
  }
}

/**
 * The one door check: a linked project owns this channel and this user is one of its approvers.
 * Anything it cannot establish is a refusal, including a config without a registry.
 */
export function isAuthorised(config, { userId, channelId } = {}) {
  if (typeof userId !== 'string' || userId === '') return false
  const project = config?.projects?.byChannel(channelId) ?? null
  if (!project) return false
  return config.projects.approversOf(project, config.allowedUserIds).includes(userId)
}

/** An approver of the desk itself: may link a channel to a project, nothing else by itself. */
export function isGlobalApprover(config, userId) {
  return typeof userId === 'string' && userId !== '' && !!config?.allowedUserIds?.includes(userId)
}
