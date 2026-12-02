import fs from 'node:fs'
import path from 'node:path'
import { DEFAULT_MODELS, validateModels } from './models.mjs'

const ID = /^[a-z][a-z0-9-]{0,30}$/
const CHANNEL = /^[CG][A-Z0-9]{6,}$/
const TEAM_KEY = /^[A-Z][A-Z0-9]{0,9}$/
// A Jira label and a Jira status name, as this desk will put them in a search or compare them.
const JIRA_LABEL = /^[A-Za-z0-9][A-Za-z0-9_-]{0,49}$/
const JIRA_STATUS = /^[A-Za-z0-9][A-Za-z0-9 ._()/-]{0,59}$/
const USER = /^[UW][A-Z0-9]{6,}$/
const ALLOW_RULE = /^(Bash|Read|Edit|Write)\(.+\)$/
const MCP_SERVER = /^[a-z0-9_-]+$/
const IDENTIFIER = /^[A-Z][A-Z0-9]{0,9}-[0-9]{1,7}$/

const MODES = ['worktree', 'in-place', 'workspace']
const PROJECT_KEYS = [
  'id',
  'name',
  'channelId',
  'repoDir',
  'mode',
  'worktreeRoot',
  'baseBranch',
  'intake',
  'profile',
  'allow',
  'mcpConfig',
  'mcpAllow',
  'approvers',
  'release',
  'notifyRequester',
  'syncStatus',
  'trustInstructions',
  'instructionsFile',
  'ship',
  'aws',
]
const DESK_KEYS = [
  'controlChannelId',
  'newProjectRoot',
  'worktreeBase',
  'linearTeamKey',
  'defaultProfile',
  'github',
  'hooksDir',
  'models',
]
const GITHUB_KEYS = ['owner', 'create']
const GITHUB_OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/
const INTAKE_KEYS = {
  none: ['kind'],
  webhook: ['kind', 'teamKeys'],
  poll: ['kind', 'teamKey', 'linearProject'],
  jira: ['kind', 'projectKey', 'label', 'assignee', 'startStatus', 'closeStatus', 'reopenStatus'],
}

/** A ticket identifier such as WS-12 or SLACK-3: the only shape a branch or worktree is named for. */
export function isValidIdentifier(identifier) {
  return typeof identifier === 'string' && IDENTIFIER.test(identifier)
}

function fail(where, message) {
  throw new Error(`ticket-desk: ${where}: ${message}`)
}

/** Is `child` the folder `parent` itself, or something under it? Both must be absolute. */
function isInside(parent, child) {
  const root = path.resolve(parent)
  const inner = path.resolve(child)
  return inner === root || inner.startsWith(`${root}${path.sep}`)
}

/**
 * Where a project's MCP config file really is, or null when it has none. Throws, naming the
 * project, when the path cannot be used.
 *
 * An MCP server is a child process started from that file, not a Bash tool call, so the deny
 * list never applies to it and `mcpAllow` has already allowed its tools. Two rules follow:
 * a relative path may not climb out of the repository it is relative to, and the file may not
 * sit inside the folder the session itself works in — an `in-place` session edits its own
 * checkout, so a config kept there would let one session choose what the next one may run.
 */
export function resolveMcpConfig(project, where = `project "${project?.id ?? ''}"`) {
  const configured = String(project?.mcpConfig ?? '').trim()
  if (!configured) return null
  const repoDir = String(project?.repoDir ?? '').trim()
  if (!path.isAbsolute(configured) && !path.isAbsolute(repoDir)) {
    fail(where, 'mcpConfig is relative, so repoDir must be an absolute path')
  }
  const file = path.isAbsolute(configured)
    ? path.normalize(configured)
    : path.resolve(repoDir, configured)
  if (!path.isAbsolute(configured) && !isInside(repoDir, file)) {
    fail(where, `mcpConfig ${JSON.stringify(configured)} leads out of ${repoDir}; give a path inside it, or an absolute one`)
  }
  if (project?.mode === 'in-place' && isInside(repoDir, file)) {
    fail(
      where,
      `mcpConfig ${file} is inside the checkout this project's sessions work in, where a session could rewrite it. ` +
        'Keep it outside, for example in ~/.config/ticket-desk/, and give the absolute path'
    )
  }
  return file
}

/**
 * Where a trusted project's standing instructions are kept, when that is not the CLAUDE.md in
 * its folder: a file of the owner's own, for instructions that should not live in a repository
 * at all. It may not be anywhere a session writes, for the same reason a session may not edit
 * CLAUDE.md: it would be instructing every session after it.
 */
function readInstructionsFile(raw, { mode, worktreeRoot }, where) {
  if (raw.instructionsFile === undefined) return {}
  const file = raw.instructionsFile
  if (typeof file !== 'string' || !path.isAbsolute(file)) fail(where, 'instructionsFile must be an absolute path')
  if (raw.trustInstructions !== true) fail(where, 'instructionsFile is only read when trustInstructions is true')
  const writable = [worktreeRoot, mode === 'in-place' ? raw.repoDir : undefined].filter((dir) => typeof dir === 'string')
  if (writable.some((dir) => isInside(dir, file))) {
    fail(where, `instructionsFile ${file} is inside a folder this project's sessions work in, where a session could rewrite it`)
  }
  return { instructionsFile: path.normalize(file) }
}

const SHIP_KEYS = ['script', 'label', 'timeoutMinutes', 'feedbackRounds', 'shippedStatus', 'heartbeatMinutes', 'variants']

/**
 * A project's ship step: the owner's own script, run when the owner presses the button under a
 * session's report. Like the instructions file, it may not be anywhere a session writes.
 */
function readShip(raw, { mode, worktreeRoot }, where) {
  if (raw.ship === undefined) return {}
  const ship = raw.ship
  if (typeof ship !== 'object' || ship === null || Array.isArray(ship)) fail(where, 'ship must be an object such as { "script": "/absolute/path" }')
  for (const key of Object.keys(ship)) if (!SHIP_KEYS.includes(key)) fail(where, `ship has an unknown key "${key}"`)
  if (typeof ship.script !== 'string' || !path.isAbsolute(ship.script)) fail(where, 'ship.script must be an absolute path')
  const writable = [worktreeRoot, mode === 'in-place' ? raw.repoDir : undefined].filter((dir) => typeof dir === 'string')
  if (writable.some((dir) => isInside(dir, ship.script))) {
    fail(where, `ship.script ${ship.script} is inside a folder this project's sessions work in, where a session could rewrite it`)
  }
  const label = ship.label ?? 'Ship it'
  if (typeof label !== 'string' || label.trim() === '' || label.length > 30) fail(where, 'ship.label must be 1 to 30 characters')
  const whole = (value, low, high) => Number.isInteger(value) && value >= low && value <= high
  const timeoutMinutes = ship.timeoutMinutes ?? 30
  if (!whole(timeoutMinutes, 1, 180)) fail(where, 'ship.timeoutMinutes must be a whole number from 1 to 180')
  const feedbackRounds = ship.feedbackRounds ?? 2
  if (!whole(feedbackRounds, 0, 5)) fail(where, 'ship.feedbackRounds must be a whole number from 0 to 5')
  const heartbeatMinutes = ship.heartbeatMinutes ?? 5
  if (!whole(heartbeatMinutes, 0, 60)) fail(where, 'ship.heartbeatMinutes must be a whole number from 0 (off) to 60')
  const out = { script: path.normalize(ship.script), label: label.trim(), timeoutMinutes, feedbackRounds, heartbeatMinutes }
  if (ship.shippedStatus !== undefined) {
    if (typeof ship.shippedStatus !== 'string' || !JIRA_STATUS.test(ship.shippedStatus)) fail(where, 'ship.shippedStatus must be the name of a status')
    out.shippedStatus = ship.shippedStatus
  }
  if (ship.variants !== undefined) out.variants = readShipVariants(ship.variants, where)
  return { ship: out }
}

const SHIP_VARIANT_KEYS = ['id', 'label', 'description']
export const SHIP_VARIANT_ID = /^[a-z][a-z0-9-]{0,19}$/

/**
 * Ways of shipping the owner offers on the card, one button each: for example a quick dev deploy
 * and a fully checked one. The desk only passes the chosen id to the owner's script; what each
 * one does is the script's business. The id travels in a button value and back, so it is held to
 * a strict pattern, and the list is short because every entry is a button on every card.
 */
function readShipVariants(variants, where) {
  if (!Array.isArray(variants) || variants.length < 1 || variants.length > 3) fail(where, 'ship.variants must list 1 to 3 ways of shipping')
  const seen = new Set()
  return variants.map((variant, index) => {
    const at = `ship.variants[${index}]`
    if (typeof variant !== 'object' || variant === null || Array.isArray(variant)) fail(where, `${at} must be an object such as { "id": "fast", "label": "Fast dev" }`)
    for (const key of Object.keys(variant)) if (!SHIP_VARIANT_KEYS.includes(key)) fail(where, `${at} has an unknown key "${key}"`)
    if (typeof variant.id !== 'string' || !SHIP_VARIANT_ID.test(variant.id)) fail(where, `${at}.id must be lowercase letters, digits and dashes, starting with a letter, at most 20 long`)
    if (seen.has(variant.id)) fail(where, `${at}.id "${variant.id}" is used more than once`)
    seen.add(variant.id)
    if (typeof variant.label !== 'string' || variant.label.trim() === '' || variant.label.length > 30) fail(where, `${at}.label must be 1 to 30 characters`)
    const description = variant.description ?? ''
    if (typeof description !== 'string' || description.length > 150) fail(where, `${at}.description must be text of at most 150 characters`)
    return { id: variant.id, label: variant.label.trim(), description: description.trim() }
  })
}

const AWS_KEYS = ['profile', 'access', 'region', 'required']
const AWS_ACCESS = ['read-only', 'admin']
// A named profile in the owner's own ~/.aws/config. The pattern is strict because this value
// becomes an argument to the aws command and a variable in a session's environment: it is never
// put through a shell, and holding it to letters, digits and dashes means it could not be
// misread as anything else even if one day it were.
const AWS_PROFILE = /^[a-z0-9][a-z0-9-]{0,63}$/
// An AWS region as AWS writes them: eu-west-1, us-east-2, us-gov-west-1, ap-southeast-3.
const AWS_REGION = /^[a-z]{2}(?:-[a-z]+){1,2}-[0-9]$/

/**
 * A project's cloud access. Absent, the project behaves exactly as every project did before
 * this existed: the aws command is refused outright and no session is given a profile.
 *
 * Present, it names one profile out of the owner's own AWS configuration and says what that
 * profile is for. `access` is not a permission the desk grants — the role behind the profile
 * decides what can really be done — it is the owner stating which kind of profile this is, so
 * that `doctor` can check the two agree and the session can be told the truth about what it
 * holds. A project claiming read-only while its role can write is a configuration fault, and
 * `doctor` reports it as a failure rather than a note.
 */
function readAws(raw, where) {
  if (raw.aws === undefined) return {}
  const aws = raw.aws
  if (typeof aws !== 'object' || aws === null || Array.isArray(aws)) {
    fail(where, 'aws must be an object such as { "profile": "acme-dev-ro", "access": "read-only" }')
  }
  for (const key of Object.keys(aws)) if (!AWS_KEYS.includes(key)) fail(where, `aws has an unknown key "${key}"`)
  if (typeof aws.profile !== 'string' || !AWS_PROFILE.test(aws.profile)) {
    fail(where, `aws.profile must be the name of a profile in your AWS configuration, matching ${AWS_PROFILE.source}`)
  }
  if (typeof aws.access !== 'string' || !AWS_ACCESS.includes(aws.access)) {
    fail(where, `aws.access must be ${AWS_ACCESS.map((value) => `"${value}"`).join(' or ')}`)
  }
  const out = {
    profile: aws.profile,
    access: aws.access,
    // Fail-closed when true: a session is not started at all while the login is stale. See
    // lib/cloud.mjs, which explains why either direction is the right one for some projects.
    required: optionalBoolean(aws.required, false, where, 'aws.required'),
  }
  if (aws.region !== undefined) {
    if (typeof aws.region !== 'string' || !AWS_REGION.test(aws.region)) {
      fail(where, `aws.region must be a region such as eu-west-1, matching ${AWS_REGION.source}`)
    }
    out.region = aws.region
  }
  return { aws: out }
}

/** The file a trusted project's standing instructions are read from. */
export function instructionsPath(project) {
  return project?.instructionsFile ?? path.join(String(project?.repoDir ?? ''), 'CLAUDE.md')
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== ''
}

function optionalBoolean(value, fallback, where, field) {
  if (value === undefined) return fallback
  if (typeof value !== 'boolean') fail(where, `${field} must be true or false`)
  return value
}

function stringArray(value, pattern, where, field) {
  if (value === undefined) return []
  if (!Array.isArray(value)) fail(where, `${field} must be an array of strings`)
  for (const entry of value) {
    if (typeof entry !== 'string' || !pattern.test(entry)) {
      fail(where, `${field} entry ${JSON.stringify(entry)} must match ${pattern.source}`)
    }
  }
  return [...value]
}

function readIntake(raw, where) {
  if (raw === undefined) return { kind: 'none' }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    fail(where, 'intake must be an object such as { "kind": "none" }')
  }
  const kind = raw.kind
  if (!Object.hasOwn(INTAKE_KEYS, kind ?? '')) {
    fail(where, 'intake.kind must be "webhook", "poll", "jira" or "none"')
  }
  for (const key of Object.keys(raw)) {
    if (!INTAKE_KEYS[kind].includes(key)) fail(where, `intake has an unknown key "${key}"`)
  }
  if (kind === 'webhook') {
    const teamKeys = stringArray(raw.teamKeys, TEAM_KEY, where, 'intake.teamKeys')
    if (teamKeys.length === 0) fail(where, 'intake.teamKeys must list at least one Linear team key')
    return { kind, teamKeys }
  }
  if (kind === 'poll') {
    if (typeof raw.teamKey !== 'string' || !TEAM_KEY.test(raw.teamKey)) {
      fail(where, `intake.teamKey must match ${TEAM_KEY.source}`)
    }
    if (!nonEmptyString(raw.linearProject)) {
      fail(where, 'intake.linearProject must be the name of a Linear project')
    }
    return { kind, teamKey: raw.teamKey, linearProject: raw.linearProject.trim() }
  }
  if (kind === 'jira') {
    if (typeof raw.projectKey !== 'string' || !TEAM_KEY.test(raw.projectKey)) {
      fail(where, `intake.projectKey must match ${TEAM_KEY.source}`)
    }
    if (typeof raw.label !== 'string' || !JIRA_LABEL.test(raw.label)) {
      fail(where, `intake.label must match ${JIRA_LABEL.source}`)
    }
    const assignee = raw.assignee ?? 'me'
    if (assignee !== 'me' && assignee !== 'anyone') fail(where, 'intake.assignee must be "me" or "anyone"')
    const intake = { kind, projectKey: raw.projectKey, label: raw.label, assignee }
    // A status the ticket is moved to when work starts, when the session is closed, and when
    // QA fails the task and it goes back to being waiting work. Left out, the ticket is not
    // moved: on a board other people read, moving is opted into and never guessed at.
    for (const field of ['startStatus', 'closeStatus', 'reopenStatus']) {
      if (raw[field] === undefined) continue
      if (typeof raw[field] !== 'string' || !JIRA_STATUS.test(raw[field])) {
        fail(where, `intake.${field} must be the name of a Jira status`)
      }
      intake[field] = raw[field]
    }
    return intake
  }
  return { kind: 'none' }
}

/**
 * Checks and fills in one project. Everything except the profile name is decided here, because
 * the list of profile names belongs to lib/profile.mjs and is injected one level up.
 */
function normaliseProject(raw, index) {
  const where = `project #${index + 1}`
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    fail(where, 'must be an object')
  }
  if (typeof raw.id !== 'string' || !ID.test(raw.id)) fail(where, `id must match ${ID.source}`)
  const named = `project "${raw.id}"`
  for (const key of Object.keys(raw)) {
    if (!PROJECT_KEYS.includes(key)) fail(named, `has an unknown key "${key}"`)
  }
  if (!nonEmptyString(raw.name)) fail(named, 'name must be a non-empty string')
  // The name is shown in Slack. `<` and `>` are how Slack writes a mention or a link, so a name
  // holding them could ping a channel every time the desk says the project's name.
  if (/[<>]/.test(raw.name)) fail(named, 'name must not contain < or >')

  const channelId = raw.channelId ?? null
  if (channelId !== null && (typeof channelId !== 'string' || !CHANNEL.test(channelId))) {
    fail(named, `channelId must match ${CHANNEL.source} or be null for an unlinked project`)
  }
  if (typeof raw.repoDir !== 'string' || !path.isAbsolute(raw.repoDir)) {
    fail(named, 'repoDir must be an absolute path')
  }

  const mode = raw.mode ?? 'worktree'
  if (!MODES.includes(mode)) fail(named, 'mode must be "worktree", "in-place" or "workspace"')
  let worktreeRoot
  if (mode === 'worktree' || mode === 'workspace') {
    if (typeof raw.worktreeRoot !== 'string' || !path.isAbsolute(raw.worktreeRoot)) {
      fail(named, `worktreeRoot must be an absolute path for a ${mode} project`)
    }
    worktreeRoot = raw.worktreeRoot
    // A workspace is a folder of the owner's own checkouts, which a session may read and never
    // edit. Ticket folders are where it does edit, so they cannot be anywhere inside it.
    if (mode === 'workspace') {
      if (isInside(raw.repoDir, worktreeRoot) || path.resolve(raw.repoDir) === path.resolve(worktreeRoot)) {
        fail(named, 'worktreeRoot must not be inside repoDir for a workspace project')
      }
      if (raw.release === true) fail(named, 'release has no meaning for a workspace project: it has no single branch to promote')
    }
  } else if (raw.worktreeRoot !== undefined) {
    fail(named, 'worktreeRoot has no meaning for an in-place project')
  }
  if (raw.baseBranch !== undefined && !nonEmptyString(raw.baseBranch)) {
    fail(named, 'baseBranch must be a non-empty string')
  }

  const mcpConfig = raw.mcpConfig ?? null
  if (mcpConfig !== null && !nonEmptyString(mcpConfig)) {
    fail(named, 'mcpConfig must be a path, relative to repoDir or absolute')
  }
  const mcpAllow = stringArray(raw.mcpAllow, MCP_SERVER, named, 'mcpAllow')
  if (mcpAllow.length > 0 && mcpConfig === null) {
    fail(named, 'mcpAllow needs an mcpConfig to allow servers from')
  }

  const project = {
    id: raw.id,
    name: raw.name.trim(),
    channelId,
    repoDir: raw.repoDir,
    mode,
    baseBranch: raw.baseBranch ?? 'main',
    intake: readIntake(raw.intake, named),
    profile: raw.profile ?? 'generic',
    allow: stringArray(raw.allow, ALLOW_RULE, named, 'allow'),
    mcpConfig,
    mcpAllow,
    approvers: stringArray(raw.approvers, USER, named, 'approvers'),
    release: optionalBoolean(raw.release, false, named, 'release'),
    notifyRequester: optionalBoolean(raw.notifyRequester, true, named, 'notifyRequester'),
    syncStatus: optionalBoolean(raw.syncStatus, true, named, 'syncStatus'),
    // Off unless the owner says the project's own CLAUDE.md is theirs and may instruct a session.
    trustInstructions: optionalBoolean(raw.trustInstructions, false, named, 'trustInstructions'),
    ...(readInstructionsFile(raw, { mode, worktreeRoot }, named)),
    ...(readShip(raw, { mode, worktreeRoot }, named)),
    ...(readAws(raw, named)),
  }
  if (worktreeRoot !== undefined) project.worktreeRoot = worktreeRoot
  if (typeof project.profile !== 'string') fail(named, 'profile must be a string')
  // Checked here so a config a session could turn into arbitrary command execution never loads.
  resolveMcpConfig(project, named)
  return project
}

/**
 * Turns the `projects` array of projects.json into checked projects, or throws naming the
 * project and the field. Nothing is guessed: a desk with malformed configuration must not start.
 */
export function validateProjects(raw, { profileNames } = {}) {
  if (!Array.isArray(profileNames) || profileNames.length === 0) {
    fail('projects', 'validateProjects needs the list of profile names from lib/profile.mjs')
  }
  if (!Array.isArray(raw) || raw.length === 0) {
    fail('projects', 'projects.json must hold a non-empty "projects" array')
  }

  const projects = raw.map((entry, index) => normaliseProject(entry, index))
  const ids = new Map()
  const channels = new Map()
  const teamKeys = new Map()
  const pollSources = new Map()
  const jiraKeys = new Map()

  for (const project of projects) {
    const named = `project "${project.id}"`
    if (!profileNames.includes(project.profile)) {
      fail(named, `profile must be one of ${profileNames.join(', ')}`)
    }
    if (ids.has(project.id)) fail(named, 'id is already used by another project')
    ids.set(project.id, project)

    if (project.channelId !== null) {
      const owner = channels.get(project.channelId)
      if (owner) fail(named, `channelId ${project.channelId} already belongs to project "${owner}"`)
      channels.set(project.channelId, project.id)
    }
    if (project.intake.kind === 'webhook') {
      for (const key of project.intake.teamKeys) {
        const owner = teamKeys.get(key)
        if (owner) fail(named, `webhook team key ${key} already belongs to project "${owner}"`)
        teamKeys.set(key, project.id)
      }
    }
    if (project.intake.kind === 'poll') {
      const source = `${project.intake.teamKey}/${project.intake.linearProject}`
      const owner = pollSources.get(source)
      if (owner) fail(named, `poll source ${source} already belongs to project "${owner}"`)
      pollSources.set(source, project.id)
    }
    if (project.intake.kind === 'jira') {
      const key = project.intake.projectKey
      const owner = jiraKeys.get(key)
      if (owner) fail(named, `Jira project ${key} already belongs to project "${owner}"`)
      jiraKeys.set(key, project.id)
    }
  }
  // A ticket number is a key and a number, whichever tracker it came from. One key meaning a
  // Linear team for one project and a Jira project for another would make a number ambiguous.
  for (const project of projects) {
    const intake = project.intake
    const linearKeys = intake.kind === 'webhook' ? intake.teamKeys : intake.kind === 'poll' ? [intake.teamKey] : []
    for (const key of linearKeys) {
      const owner = jiraKeys.get(key)
      if (owner) fail(`project "${project.id}"`, `Linear team key ${key} is also the Jira project key of project "${owner}"`)
    }
  }
  return projects
}

/**
 * The optional `desk` block: settings for the desk itself rather than for one project. Absent,
 * it is null and the control channel and new-project features do not exist. Present, it is as
 * strict as a project: a typo must not quietly switch a feature off or move where repos go.
 */
export function validateDesk(raw, { projects = [], profileNames = [] } = {}) {
  if (raw === undefined || raw === null) return null
  if (typeof raw !== 'object' || Array.isArray(raw)) fail('desk', 'desk must be an object')
  for (const key of Object.keys(raw)) {
    if (!DESK_KEYS.includes(key)) fail('desk', `has an unknown key "${key}"`)
  }

  const absolute = (field) => {
    const value = raw[field]
    if (value === undefined || value === null) return null
    if (!nonEmptyString(value) || !path.isAbsolute(value)) fail('desk', `${field} must be an absolute path`)
    return value
  }

  const controlChannelId = raw.controlChannelId ?? null
  if (controlChannelId !== null) {
    if (typeof controlChannelId !== 'string' || !CHANNEL.test(controlChannelId)) {
      fail('desk', `controlChannelId must match ${CHANNEL.source} or be null`)
    }
    const owner = projects.find((project) => project.channelId === controlChannelId)
    if (owner) fail('desk', `controlChannelId ${controlChannelId} already belongs to project "${owner.id}"`)
  }

  const linearTeamKey = raw.linearTeamKey ?? null
  if (linearTeamKey !== null && (typeof linearTeamKey !== 'string' || !TEAM_KEY.test(linearTeamKey))) {
    fail('desk', `linearTeamKey must match ${TEAM_KEY.source}`)
  }

  const defaultProfile = raw.defaultProfile ?? 'generic'
  if (typeof defaultProfile !== 'string' || !profileNames.includes(defaultProfile)) {
    fail('desk', `defaultProfile must be one of ${profileNames.join(', ')}`)
  }

  let github = null
  if (raw.github !== undefined && raw.github !== null) {
    if (typeof raw.github !== 'object' || Array.isArray(raw.github)) fail('desk', 'github must be an object')
    for (const key of Object.keys(raw.github)) {
      if (!GITHUB_KEYS.includes(key)) fail('desk', `github has an unknown key "${key}"`)
    }
    if (typeof raw.github.owner !== 'string' || !GITHUB_OWNER.test(raw.github.owner)) {
      fail('desk', 'github.owner must be a GitHub user or organisation name')
    }
    if (typeof raw.github.create !== 'boolean') fail('desk', 'github.create must be true or false')
    github = { owner: raw.github.owner, create: raw.github.create }
  }

  const newProjectRoot = absolute('newProjectRoot')
  const worktreeBase = absolute('worktreeBase')
  const hooksDir = absolute('hooksDir')

  // New repositories and their worktrees must not sit inside one another: a worktree folder
  // inside the repositories folder is one project name away from being a repository itself.
  if (newProjectRoot && worktreeBase && (isInside(newProjectRoot, worktreeBase) || isInside(worktreeBase, newProjectRoot))) {
    fail('desk', 'worktreeBase and newProjectRoot must be separate folders, neither inside the other')
  }
  // A hook is run as the owner, outside every limit a session works under. It must not live
  // anywhere a session can write: not in a project, not where projects or worktrees are made.
  if (hooksDir) {
    const writable = [
      ...projects.flatMap((project) => [project.repoDir, project.worktreeRoot]),
      newProjectRoot,
      worktreeBase,
    ].filter(Boolean)
    const clash = writable.find((dir) => isInside(dir, hooksDir))
    if (clash) fail('desk', `hooksDir must not be inside ${clash}, where a session can write`)
  }

  return {
    controlChannelId,
    newProjectRoot,
    worktreeBase,
    linearTeamKey,
    defaultProfile,
    github,
    hooksDir,
    // The models offered on a card. The first is the one used when nothing is chosen.
    models: raw.models === undefined || raw.models === null ? DEFAULT_MODELS : validateModels(raw.models),
  }
}

function csv(value) {
  return String(value ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
}

/**
 * The one project a WindowShop-era desk describes with its env variables.
 *
 * Invariant 8: its sessions and its tickets must behave exactly as they did before this repo
 * existed. Two fields carry that weight. The name reaches the session's own rules, which read
 * "one WindowShop ticket". `notifyRequester` is off, because that desk never wrote anything on
 * a requester's Linear ticket and switching it on would start commenting on other people's
 * tickets the first time it is restarted.
 */
function legacyProject(legacyEnv = {}) {
  const teamKeys = csv(legacyEnv.TICKET_TEAM_KEYS)
  return {
    id: 'default',
    name: 'WindowShop',
    notifyRequester: false,
    channelId: String(legacyEnv.SLACK_CHANNEL_ID ?? '').trim() || null,
    repoDir: String(legacyEnv.TICKET_REPO_DIR ?? '').trim(),
    mode: 'worktree',
    worktreeRoot: String(legacyEnv.TICKET_WORKTREE_ROOT ?? '').trim(),
    baseBranch: String(legacyEnv.TICKET_BASE_BRANCH ?? '').trim() || 'main',
    intake: teamKeys.length > 0 ? { kind: 'webhook', teamKeys } : { kind: 'none' },
    profile: 'node-web',
    release: true,
  }
}

function makeRegistry(projects, { legacy, desk = null }) {
  return {
    all: projects,
    /** Settings for the desk itself, or null when projects.json has no `desk` block. */
    desk,
    /** The models an approver may choose between; always present, block or no block. */
    models: desk?.models ?? DEFAULT_MODELS,
    byId: (id) => projects.find((project) => project.id === id) ?? null,
    byChannel(channelId) {
      if (typeof channelId !== 'string' || channelId === '') return null
      return projects.find((project) => project.channelId === channelId) ?? null
    },
    /** Which project a ticket identifier belongs to, by the key before the '-'. Webhook and Jira projects. */
    forIdentifier(identifier) {
      if (!isValidIdentifier(identifier)) return null
      if (legacy) return projects[0] ?? null
      const key = identifier.slice(0, identifier.indexOf('-'))
      return (
        projects.find(
          (project) =>
            (project.intake.kind === 'webhook' && project.intake.teamKeys.includes(key)) ||
            (project.intake.kind === 'jira' && project.intake.projectKey === key)
        ) ?? null
      )
    },
    /** A project's own approvers when it names any, otherwise the desk's global ones. */
    approversOf(project, globalApprovers = []) {
      if (!project) return []
      if (project.approvers?.length > 0) return [...project.approvers]
      return Array.isArray(globalApprovers) ? [...globalApprovers] : []
    },
    unlinked: () => projects.filter((project) => project.channelId === null),
  }
}

/**
 * Builds the registry. With no projects file the legacy env variables describe exactly one
 * project, so a WindowShop-era desk keeps working; anything else fails closed and loud.
 */
export function loadProjects({ file, legacyEnv = {}, profileNames, fsImpl = fs } = {}) {
  let text = null
  if (nonEmptyString(file)) {
    try {
      text = fsImpl.readFileSync(file, 'utf8')
    } catch (error) {
      if (error.code !== 'ENOENT') {
        throw new Error(`ticket-desk: cannot read ${file} (${error.code ?? error.message})`)
      }
    }
  }
  if (text === null) {
    return makeRegistry(validateProjects([legacyProject(legacyEnv)], { profileNames }), {
      legacy: true,
    })
  }

  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new Error(`ticket-desk: ${file} is not valid JSON (${error.message})`)
  }
  if (typeof parsed !== 'object' || parsed === null || !Array.isArray(parsed.projects)) {
    throw new Error(`ticket-desk: ${file} must hold a "projects" array`)
  }
  const projects = validateProjects(parsed.projects, { profileNames })
  return makeRegistry(projects, {
    legacy: false,
    desk: validateDesk(parsed.desk, { projects, profileNames }),
  })
}

/**
 * Every way linking can be refused. The caller answers in a channel, which may be one no
 * project owns and anyone may be sitting in, so it says one fixed sentence per class and never
 * repeats the detail: the detail names other projects, their channel ids and a path on the
 * owner's computer.
 */
export const LINK_REFUSALS = Object.freeze({
  'bad-channel': 'bad-channel',
  'no-file': 'no-file',
  unreadable: 'unreadable',
  'unknown-project': 'unknown-project',
  'channel-taken': 'channel-taken',
})

function linkFail(code, message) {
  const error = new Error(`ticket-desk: ${message}`)
  error.reason = code
  throw error
}

/**
 * Points a project at a Slack channel, rewriting projects.json through a temp file so a crash
 * mid-write cannot leave half a registry behind. Every other project is written back as it was.
 *
 * A project that already has a channel is moved to this one, and the channel it came from is
 * reported so the move can be stated out loud. The command only reaches here from an approver
 * of the desk itself, posting in a channel no project owns, so the one thing still refused is
 * a channel another project is already using.
 */
export function linkProject({ file, projectId, channelId, fsImpl = fs } = {}) {
  if (typeof channelId !== 'string' || !CHANNEL.test(channelId)) {
    linkFail('bad-channel', `channelId must match ${CHANNEL.source}`)
  }
  if (!nonEmptyString(file)) linkFail('no-file', 'linking needs a projects file')

  let text
  try {
    text = fsImpl.readFileSync(file, 'utf8')
  } catch (error) {
    linkFail('unreadable', `cannot read ${file} (${error.code ?? error.message})`)
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    linkFail('unreadable', `${file} is not valid JSON (${error.message})`)
  }
  if (typeof parsed !== 'object' || parsed === null || !Array.isArray(parsed.projects)) {
    linkFail('unreadable', `${file} must hold a "projects" array`)
  }

  const entry = parsed.projects.find((item) => item?.id === projectId)
  if (!entry) linkFail('unknown-project', `there is no project "${projectId}" in ${file}`)
  const taken = parsed.projects.find((item) => item !== entry && item?.channelId === channelId)
  if (taken) {
    linkFail('channel-taken', `${channelId} already belongs to project "${taken.id}"`)
  }

  const movedFrom = nonEmptyString(entry.channelId) ? entry.channelId : null
  if (movedFrom === channelId) return { project: normaliseProject(entry, parsed.projects.indexOf(entry)), movedFrom }
  entry.channelId = channelId
  const project = normaliseProject(entry, parsed.projects.indexOf(entry))
  const tmp = `${file}.tmp`
  fsImpl.writeFileSync(tmp, `${JSON.stringify(parsed, null, 2)}\n`, { mode: 0o644 })
  fsImpl.renameSync(tmp, file)
  return { project, movedFrom }
}

/** Reads projects.json for a rewrite, or throws with the same refusal codes linking uses. */
function readForRewrite(file, fsImpl) {
  let text
  try {
    text = fsImpl.readFileSync(file, 'utf8')
  } catch (error) {
    linkFail('unreadable', `cannot read ${file} (${error.code ?? error.message})`)
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    linkFail('unreadable', `${file} is not valid JSON (${error.message})`)
  }
  if (typeof parsed !== 'object' || parsed === null || !Array.isArray(parsed.projects)) {
    linkFail('unreadable', `${file} must hold a "projects" array`)
  }
  return parsed
}

function writeWhole(file, parsed, fsImpl) {
  const tmp = `${file}.tmp`
  fsImpl.writeFileSync(tmp, `${JSON.stringify(parsed, null, 2)}\n`, { mode: 0o644 })
  fsImpl.renameSync(tmp, file)
}

/**
 * Makes a channel the desk's control channel. Like linking a project it only ever reaches here
 * from an approver of the desk itself in a channel nothing owns, and it refuses a channel a
 * project is using. The whole file is validated before it is written.
 */
export function linkDesk({ file, channelId, profileNames, fsImpl = fs } = {}) {
  if (typeof channelId !== 'string' || !CHANNEL.test(channelId)) {
    linkFail('bad-channel', `channelId must match ${CHANNEL.source}`)
  }
  if (!nonEmptyString(file)) linkFail('no-file', 'linking needs a projects file')
  const parsed = readForRewrite(file, fsImpl)
  const taken = parsed.projects.find((item) => item?.channelId === channelId)
  if (taken) linkFail('channel-taken', `${channelId} already belongs to project "${taken.id}"`)

  const movedFrom = nonEmptyString(parsed.desk?.controlChannelId) ? parsed.desk.controlChannelId : null
  if (movedFrom === channelId) return { movedFrom }
  parsed.desk = { ...(parsed.desk ?? {}), controlChannelId: channelId }
  const projects = validateProjects(parsed.projects, { profileNames })
  validateDesk(parsed.desk, { projects, profileNames })
  writeWhole(file, parsed, fsImpl)
  return { movedFrom: movedFrom === channelId ? null : movedFrom }
}

/**
 * Appends one project to projects.json. The file as it would be is validated in full first, so
 * a project that clashes with another, or with the control channel, never reaches the disk.
 */
export function addProject({ file, project, profileNames, fsImpl = fs } = {}) {
  if (!nonEmptyString(file)) fail('projects', 'adding a project needs a projects file')
  let parsed
  try {
    parsed = readForRewrite(file, fsImpl)
  } catch (error) {
    throw new Error(error.message)
  }
  parsed.projects = [...parsed.projects, project]
  const projects = validateProjects(parsed.projects, { profileNames })
  if (project?.channelId && parsed.desk?.controlChannelId === project.channelId) {
    fail(`project "${project.id}"`, `channelId ${project.channelId} is the desk's control channel`)
  }
  validateDesk(parsed.desk, { projects, profileNames })
  writeWhole(file, parsed, fsImpl)
}
