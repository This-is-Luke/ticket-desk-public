/**
 * "new project <name>" from the control channel: parse it, plan it, show the plan on a card,
 * and after the confirm button make the repository, the GitHub repository, the Linear project,
 * the Slack channel and the registry entry.
 *
 * The text comes from Slack, so it only ever selects values that are then checked against
 * strict patterns (invariant 9): the id is derived, never taken as typed, and a git URL is one
 * of two exact GitHub shapes or the whole request is refused. Every command is a program and an
 * argument array; nothing reaches a shell. Nothing made here is ever deleted again: when a step
 * fails, the steps list says exactly what exists.
 */

import fs from 'node:fs'
import path from 'node:path'

// The same rules lib/projects.mjs validates, so an entry built here always loads.
const ID = /^[a-z][a-z0-9-]{0,30}$/
const ID_MAX = 31
const CHANNEL = /^[CG][A-Z0-9]{6,}$/
const TEAM_KEY = /^[A-Z][A-Z0-9]{0,9}$/
const GITHUB_PART = /^[A-Za-z0-9._-]+$/
const NAME_MAX = 80
const DETAIL_MAX = 300
const SECTION_MAX = 3000

const REQUEST = /^new\s+project(?:\s+([\s\S]*))?$/i
const HTTPS_PREFIX = 'https://github.com/'
const SSH_PREFIX = 'git@github.com:'

// Used only when git has no identity of its own, and then only for the one first commit.
const FALLBACK_IDENTITY = { 'user.name': 'ticket-desk', 'user.email': 'ticket-desk@localhost' }

function escapeSlack(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function cut(text, max) {
  if (text.length <= max) return text
  return text.slice(0, max).replace(/&[a-z]{0,4}$/, '')
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== ''
}

const refuse = (reason) => ({ ok: false, reason })

/**
 * A word that could be meant as a URL, a path or an option. Such a word is either the one
 * accepted git URL or the reason the request is refused; it never quietly becomes part of the
 * project's name.
 */
function looksLikeLocation(word) {
  return /^-./.test(word) || /[/\\@]/.test(word) || /:./.test(word)
}

function githubPart(part) {
  return GITHUB_PART.test(part) && !part.includes('..') && !/^\.+$/.test(part)
}

/** `{ owner, repo }` for one of the two accepted GitHub URL shapes, otherwise null. */
function parseGitUrl(url) {
  if (typeof url !== 'string') return null
  let rest
  if (url.startsWith(HTTPS_PREFIX)) rest = url.slice(HTTPS_PREFIX.length)
  else if (url.startsWith(SSH_PREFIX)) rest = url.slice(SSH_PREFIX.length)
  else return null
  const parts = rest.split('/')
  if (parts.length !== 2) return null
  const owner = parts[0]
  const repo = parts[1].endsWith('.git') ? parts[1].slice(0, -'.git'.length) : parts[1]
  if (!githubPart(owner) || !githubPart(repo)) return null
  return { owner, repo }
}

function idFor(name) {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

export function parseNewProject(text) {
  if (typeof text !== 'string') return refuse('Write it as: new project <name>')
  const match = REQUEST.exec(text.trim())
  if (!match) return refuse('Write it as: new project <name>, optionally followed by a GitHub URL')

  const words = String(match[1] ?? '').split(/\s+/).filter(Boolean)
  const locations = words.map((word, index) => (looksLikeLocation(word) ? index : -1)).filter((index) => index >= 0)
  if (locations.length > 1) {
    return refuse('Give at most one git URL, after the name. Nothing was planned.')
  }
  let gitUrl = null
  if (locations.length === 1) {
    const [at] = locations
    if (at !== words.length - 1) {
      return refuse('Put the git URL last, after the name. Nothing was planned.')
    }
    gitUrl = words.pop()
    if (!parseGitUrl(gitUrl)) {
      return refuse(
        'That git URL is not one this desk will clone. Use https://github.com/<owner>/<repo> or ' +
          'git@github.com:<owner>/<repo> (optionally ending .git), where owner and repo are letters, ' +
          'digits, dots, dashes and underscores. Nothing was planned.'
      )
    }
  }

  const name = words.join(' ')
  if (name === '') return refuse('Give the project a name: new project <name>')
  if (/[\u0000-\u001f\u007f]/.test(name)) return refuse('The project name cannot hold control characters.')
  if (name.length > NAME_MAX) return refuse(`Keep the project name to ${NAME_MAX} characters or fewer.`)

  const id = idFor(name)
  if (id === '') {
    return refuse('The name needs at least one plain letter (a to z) or digit, so it can be given an id.')
  }
  if (!/^[a-z]/.test(id)) {
    return refuse(`The project id would be "${id}", and an id must start with a letter. Start the name with a letter.`)
  }
  if (id.length > ID_MAX) {
    return refuse(`The project id would be ${id.length} characters long; it can be at most ${ID_MAX}. Use a shorter name.`)
  }
  if (!ID.test(id)) return refuse(`"${id}" is not a usable project id.`)
  return { ok: true, name, id, gitUrl }
}

function absoluteSetting(desk, key, meaning) {
  const value = desk?.[key]
  if (!nonEmptyString(value)) {
    return { error: `Add desk.${key} to projects.json: the absolute folder ${meaning}.` }
  }
  if (!path.isAbsolute(value)) {
    return { error: `desk.${key} in projects.json must be an absolute path: the folder ${meaning}.` }
  }
  return { value }
}

export function planNewProject({ request, desk, registry, fsImpl = fs } = {}) {
  if (request?.ok === false) return refuse(String(request.reason ?? 'The request was refused.'))
  if (request?.ok !== true || typeof request.id !== 'string' || !ID.test(request.id) || !nonEmptyString(request.name)) {
    return refuse('That is not a new project request this desk can plan.')
  }
  const { id } = request
  const name = request.name.trim()
  const gitUrl = request.gitUrl ?? null
  if (gitUrl !== null && !parseGitUrl(gitUrl)) return refuse('That git URL is not one this desk will clone.')
  const source = gitUrl === null ? 'init' : 'clone'

  const root = absoluteSetting(desk, 'newProjectRoot', 'new repositories are made in')
  if (root.error) return refuse(root.error)
  const trees = absoluteSetting(desk, 'worktreeBase', "new projects' worktrees go in")
  if (trees.error) return refuse(trees.error)

  let linear = null
  if (nonEmptyString(desk.linearTeamKey)) {
    if (!TEAM_KEY.test(desk.linearTeamKey)) {
      return refuse('desk.linearTeamKey in projects.json must be a Linear team key such as LEO.')
    }
    linear = { teamKey: desk.linearTeamKey, projectName: name }
  }

  let github = null
  if (source === 'init' && desk.github?.create === true) {
    const owner = desk.github.owner
    if (typeof owner !== 'string' || !githubPart(owner) || owner.startsWith('-')) {
      return refuse('Set desk.github.owner in projects.json to the GitHub account new repositories belong to.')
    }
    github = { owner, repo: id }
  }

  const existing = Array.isArray(registry?.all) ? registry.all : []
  const sameId = existing.find((project) => String(project?.id ?? '').toLowerCase() === id)
  if (sameId) return refuse(`There is already a project with the id "${id}". Choose another name.`)
  const sameName = existing.find(
    (project) => String(project?.name ?? '').trim().toLowerCase() === name.toLowerCase()
  )
  if (sameName) {
    return refuse(`There is already a project named "${String(sameName.name).trim()}". Choose another name.`)
  }
  // Two projects may not poll the same Linear project; the entry would fail to load.
  if (linear) {
    const samePoll = existing.find(
      (project) =>
        project?.intake?.kind === 'poll' &&
        project.intake.teamKey === linear.teamKey &&
        project.intake.linearProject === linear.projectName
    )
    if (samePoll) {
      return refuse(
        `The Linear project "${name}" in team ${linear.teamKey} already feeds project "${samePoll.id}". Choose another name.`
      )
    }
  }

  const repoDir = path.join(root.value, id)
  let exists
  try {
    exists = fsImpl.existsSync(repoDir)
  } catch (error) {
    return refuse(`${repoDir} could not be checked (${error.code ?? error.message}).`)
  }
  if (exists) {
    return refuse(`${repoDir} already exists, and nothing is made over an existing folder. Choose another name.`)
  }

  return {
    ok: true,
    plan: {
      id,
      name,
      repoDir,
      worktreeRoot: path.join(trees.value, id),
      baseBranch: 'main',
      source,
      gitUrl,
      profile: desk.defaultProfile ?? 'generic',
      linear,
      channelName: id,
      github,
    },
  }
}

/** A path in a code span, unless the path itself would close the span. */
function code(text) {
  const escaped = escapeSlack(text)
  return escaped.includes('`') ? escaped : `\`${escaped}\``
}

export function buildNewProjectCard({ plan, value } = {}) {
  const name = escapeSlack(plan?.name)
  const id = escapeSlack(plan?.id)
  const items = []
  if (plan?.source === 'clone') {
    items.push(`A git repository in ${code(plan.repoDir)}, cloned from ${escapeSlack(plan.gitUrl)}.`)
  } else {
    items.push(`A new git repository in ${code(plan?.repoDir)}, on branch main, with a first commit holding a one-line README.`)
  }
  if (plan?.github) {
    items.push(
      `A private GitHub repository ${escapeSlack(`${plan.github.owner}/${plan.github.repo}`)}, set as that folder's origin.`
    )
  }
  if (plan?.linear) {
    items.push(
      `A Linear project "${escapeSlack(plan.linear.projectName)}" in team ${escapeSlack(plan.linear.teamKey)}. ` +
        'If one of that name already exists there, it is used instead.'
    )
  }
  items.push(`A Slack channel #${escapeSlack(plan?.channelName)}, with you invited to it.`)
  items.push(
    `An entry "${id}" in the desk's project list: worktrees in ${code(plan?.worktreeRoot)}, ` +
      `base branch ${escapeSlack(plan?.baseBranch ?? 'main')}, profile ${escapeSlack(plan?.profile)}.`
  )

  const list = items.map((item, index) => `${index + 1}. ${item}`).join('\n')
  return {
    text: `New project ${name}: press Create to make it.`,
    blocks: [
      { type: 'section', text: { type: 'mrkdwn', text: cut(`*New project: ${name}*\nThis will make, in this order:`, SECTION_MAX) } },
      { type: 'section', text: { type: 'mrkdwn', text: cut(list, SECTION_MAX) } },
      {
        type: 'context',
        elements: [
          {
            type: 'mrkdwn',
            text:
              'Nothing happens until you press Create. If a step fails, the others still run and ' +
              'nothing is deleted; you get a list of exactly what was made.',
          },
        ],
      },
      {
        type: 'actions',
        elements: [
          {
            type: 'button',
            style: 'primary',
            action_id: 'new_project_confirm',
            value,
            text: { type: 'plain_text', text: 'Create' },
          },
          {
            type: 'button',
            action_id: 'new_project_cancel',
            value,
            text: { type: 'plain_text', text: 'Cancel' },
          },
        ],
      },
    ],
  }
}

/** The useful end of a failed command or call, short enough for a step line. */
function failureText(error) {
  const text = String(error?.stderr || error?.message || error || 'unknown error').trim()
  return text.length > DETAIL_MAX ? `…${text.slice(-DETAIL_MAX)}` : text
}

function slackErrorCode(error) {
  return (
    error?.data?.error ??
    (typeof error?.code === 'string' ? error.code : null) ??
    /failed: ([a-z_]+)/.exec(String(error?.message ?? ''))?.[1] ??
    failureText(error)
  )
}

/** The `-c` settings the first commit needs: only the identity keys git has no value for. */
async function missingIdentity(run, repoDir) {
  const settings = []
  for (const key of Object.keys(FALLBACK_IDENTITY)) {
    let configured = false
    try {
      const { stdout } = await run('git', ['-C', repoDir, 'config', '--get', key])
      configured = String(stdout ?? '').trim() !== ''
    } catch {
      configured = false
    }
    if (!configured) settings.push('-c', `${key}=${FALLBACK_IDENTITY[key]}`)
  }
  return settings
}

async function makeRepository(plan, { run, fsImpl }) {
  if (typeof run !== 'function') throw new Error('no command runner was given')
  const { repoDir } = plan
  if (!nonEmptyString(repoDir) || !path.isAbsolute(repoDir)) throw new Error('the plan has no absolute folder')
  if (!ID.test(String(plan.id ?? ''))) throw new Error('the plan has no valid project id')
  // Invariant 10: re-check at the moment of acting, not only when the card was built.
  if (fsImpl.existsSync(repoDir)) {
    return { ok: false, detail: `${repoDir} already exists, so nothing was made. Choose another name.` }
  }

  if (plan.source === 'clone') {
    const url = plan.gitUrl
    if (!nonEmptyString(url) || url.startsWith('-')) throw new Error('the plan has no usable git URL')
    await run('git', ['clone', '-q', '--', url, repoDir])
    let detail = `Cloned ${url} into ${repoDir}.`
    try {
      const { stdout } = await run('git', ['-C', repoDir, 'symbolic-ref', '--short', 'HEAD'])
      const branch = String(stdout ?? '').trim().slice(0, 120)
      if (branch && branch !== 'main') {
        detail += ` Its default branch is ${branch}, not main: set "baseBranch": "${branch}" for this project in projects.json.`
      }
    } catch {
      // An empty or detached clone has no branch to report.
    }
    return { ok: true, detail }
  }

  await run('git', ['init', '-q', '-b', 'main', '--', repoDir])
  fsImpl.writeFileSync(path.join(repoDir, 'README.md'), `# ${plan.name}\n`)
  await run('git', ['-C', repoDir, 'add', '--', 'README.md'])
  const identity = await missingIdentity(run, repoDir)
  await run('git', [...identity, '-C', repoDir, 'commit', '-q', '-m', 'First commit'])
  return { ok: true, detail: `Made ${repoDir} on branch main, with a first commit holding README.md.` }
}

async function makeGithub(plan, { run }) {
  if (!plan.github) return { ok: true, skipped: true, detail: 'Skipped: no GitHub repository was asked for.' }
  const { owner, repo } = plan.github
  if (!githubPart(String(owner ?? '')) || !githubPart(String(repo ?? '')) || owner.startsWith('-') || repo.startsWith('-')) {
    return { ok: false, detail: 'The GitHub owner or repository name is not usable, so none was made.' }
  }
  await run(
    'gh',
    ['repo', 'create', `${owner}/${repo}`, '--private', '--source', plan.repoDir, '--remote', 'origin'],
    { cwd: plan.repoDir }
  )
  return { ok: true, detail: `Made the private GitHub repository ${owner}/${repo} and set it as origin.` }
}

async function makeLinear(plan, { apiKey, linear }) {
  const none = { kind: 'none' }
  if (!nonEmptyString(apiKey)) {
    return {
      step: { ok: true, skipped: true, detail: 'Skipped: there is no Linear API key, so the project takes work from Slack only.' },
      intake: none,
    }
  }
  if (!plan.linear || !nonEmptyString(plan.linear.teamKey)) {
    return {
      step: { ok: true, skipped: true, detail: 'Skipped: the desk has no linearTeamKey, so the project takes work from Slack only.' },
      intake: none,
    }
  }
  const { teamKey, projectName } = plan.linear
  if (!TEAM_KEY.test(teamKey) || !nonEmptyString(projectName)) {
    return { step: { ok: false, detail: 'The Linear team key or project name is not usable.' }, intake: none }
  }
  const team = await linear.findTeam(apiKey, teamKey)
  if (!team?.id) return { step: { ok: false, detail: `There is no Linear team ${teamKey}.` }, intake: none }
  const found = await linear.findProject(apiKey, { teamId: team.id, name: projectName })
  const made =
    found ??
    (await linear.createProject(apiKey, {
      teamId: team.id,
      name: projectName,
      description: `Work for ${projectName}, served by the ticket desk.`,
    }))
  if (!made?.id) return { step: { ok: false, detail: 'Linear did not return a project.' }, intake: none }
  const linearProject = nonEmptyString(made.name) ? made.name.trim() : projectName
  const where = made.url ? ` ${made.url}` : ''
  return {
    step: {
      ok: true,
      detail: found
        ? `Using the existing Linear project "${linearProject}" in team ${teamKey}.${where}`
        : `Made the Linear project "${linearProject}" in team ${teamKey}.${where}`,
    },
    intake: { kind: 'poll', teamKey, linearProject },
  }
}

async function makeChannel(plan, { slack, approverId }) {
  const channel = plan.channelName
  const linkLater = `Create a channel for it, invite this desk's Slack app, and post \`link ${plan.id}\` there.`
  if (typeof slack !== 'function') {
    return { step: { ok: false, detail: `No Slack client was given, so no channel was made. ${linkLater}` }, channelId: null }
  }
  let created
  try {
    // Private: a project's channel shows session output and diffs, which is not for everyone in
    // the workspace to wander into. The owner invites whoever should see it.
    created = await slack('conversations.create', { name: channel, is_private: true })
  } catch (error) {
    const code = slackErrorCode(error)
    let detail
    if (code === 'name_taken') {
      detail = `A channel named #${channel} already exists, so none was made and the project is not linked yet. ${linkLater}`
    } else if (code === 'missing_scope') {
      detail = `This Slack app may not create channels (missing_scope), so the project is not linked yet. ${linkLater}`
    } else {
      detail = `The channel #${channel} could not be made (${code}), so the project is not linked yet. ${linkLater}`
    }
    return { step: { ok: false, detail }, channelId: null }
  }
  const channelId = created?.channel?.id
  if (typeof channelId !== 'string' || !CHANNEL.test(channelId)) {
    return { step: { ok: false, detail: `Slack did not return a usable channel id. ${linkLater}` }, channelId: null }
  }
  if (!nonEmptyString(approverId)) {
    return { step: { ok: true, detail: `Made #${channel}.` }, channelId }
  }
  try {
    await slack('conversations.invite', { channel: channelId, users: approverId })
  } catch (error) {
    return {
      step: {
        ok: false,
        detail: `Made #${channel} and linked it, but could not add you to it (${slackErrorCode(error)}). Join it from Slack's channel list.`,
      },
      channelId,
    }
  }
  return { step: { ok: true, detail: `Made #${channel} and invited you.` }, channelId }
}

/** Runs one step; anything it throws becomes that step's failure, never the caller's. */
async function attempt(fn) {
  try {
    return await fn()
  } catch (error) {
    return { ok: false, detail: failureText(error) }
  }
}

export async function executeNewProject({ plan, deps = {} } = {}) {
  const { run, fsImpl = fs, apiKey, linear, slack, approverId, addProject } = deps ?? {}
  const steps = []
  const record = (name, result) => {
    const entry = { name, ok: result.ok === true, detail: String(result.detail ?? '') }
    if (result.skipped) entry.skipped = true
    steps.push(entry)
    return entry
  }

  if (!plan || typeof plan !== 'object') {
    record('repository', { ok: false, detail: 'There is no plan to carry out.' })
    return { steps, project: null }
  }
  const repository = record('repository', await attempt(() => makeRepository(plan, { run, fsImpl })))
  if (!repository.ok) return { steps, project: null }

  record('github', await attempt(() => makeGithub(plan, { run })))

  let intake = { kind: 'none' }
  const linearStep = await attempt(async () => {
    const result = await makeLinear(plan, { apiKey, linear })
    intake = result.intake
    return result.step
  })
  record('linear', linearStep)

  let channelId = null
  const channelStep = await attempt(async () => {
    const result = await makeChannel(plan, { slack, approverId })
    channelId = result.channelId
    return result.step
  })
  record('channel', channelStep)

  const project = {
    id: plan.id,
    name: plan.name,
    channelId,
    repoDir: plan.repoDir,
    mode: 'worktree',
    worktreeRoot: plan.worktreeRoot,
    baseBranch: 'main',
    intake,
    profile: plan.profile ?? 'generic',
  }
  const registered = record(
    'registered',
    await attempt(async () => {
      if (typeof addProject !== 'function') throw new Error('no way to add the project to the registry was given')
      await addProject({ project })
      return {
        ok: true,
        detail: channelId
          ? `Added "${plan.id}" to the project list, linked to its channel.`
          : `Added "${plan.id}" to the project list, not linked to a channel yet.`,
      }
    })
  )
  // project is null unless it is really in the registry, so a caller cannot announce one that is not.
  return { steps, project: registered.ok ? project : null }
}
