import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import { isValidIdentifier } from './config.mjs'

const run = promisify(execFile)

const ATTEMPT = /^(.*)-attempt-([0-9]{1,6})$/

/**
 * What a ticket's folder and branch are called on one attempt at it.
 *
 * A ticket is normally worked on once, and that attempt is the plain identifier: nothing about
 * the names changes for the great majority of work. When QA sends a task back the desk starts
 * again from the project's base branch rather than carrying on in the old copy, and the new
 * attempt needs names of its own — otherwise the fresh start would either reuse the folder it
 * was meant to leave behind, or commit on the branch whose work was just rejected.
 */
export function attemptName(identifier, attempt) {
  const number = Number(attempt)
  return Number.isInteger(number) && number > 1 ? `${identifier}-attempt-${number}` : String(identifier)
}

/** The ticket and the attempt a folder name stands for. A plain name is the first attempt. */
export function splitAttempt(name) {
  const text = String(name ?? '')
  const match = ATTEMPT.exec(text)
  const attempt = match ? Number(match[2]) : 1
  return match && attempt > 1 ? { identifier: match[1], attempt } : { identifier: text, attempt: 1 }
}

export function worktreePlan(config, identifier, { attempt = 1 } = {}) {
  if (!isValidIdentifier(identifier)) {
    throw new Error(`ticket-desk: refusing unsafe ticket identifier ${JSON.stringify(identifier)}`)
  }
  const name = attemptName(identifier, attempt)
  return {
    dir: path.join(config.worktreeRoot, name),
    branch: `ticket/${name.toLowerCase()}`,
  }
}

async function branchExists(repoDir, branch) {
  try {
    await run('git', ['-C', repoDir, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])
    return true
  } catch {
    return false
  }
}

/** Makes (or reuses) the ticket's own worktree so the main checkout is never touched. */
export async function ensureWorktree(config, identifier, { attempt = 1 } = {}) {
  const plan = worktreePlan(config, identifier, { attempt })
  if (fs.existsSync(path.join(plan.dir, '.git'))) return plan
  fs.mkdirSync(config.worktreeRoot, { recursive: true })
  const args = (await branchExists(config.repoDir, plan.branch))
    ? ['-C', config.repoDir, 'worktree', 'add', plan.dir, plan.branch]
    : ['-C', config.repoDir, 'worktree', 'add', '-b', plan.branch, plan.dir, config.baseBranch]
  await run('git', args)
  return plan
}

/**
 * Removes a finished session's worktree, but only when nothing would be lost: uncommitted
 * work keeps it in place. The branch, and every commit on it, always stays.
 */
export async function removeWorktree(config, identifier, { dryRun = false, attempt = 1 } = {}) {
  const plan = worktreePlan(config, identifier, { attempt })
  if (!fs.existsSync(plan.dir)) {
    if (!dryRun) await run('git', ['-C', config.repoDir, 'worktree', 'prune']).catch(() => {})
    return { removed: true }
  }
  const { stdout } = await run('git', ['-C', plan.dir, 'status', '--porcelain'])
  if (stdout.trim() !== '') return { removed: false, reason: 'it has uncommitted changes' }
  // A dry run answers "would this be removed?" so the record can be written before it is.
  if (!dryRun) await run('git', ['-C', config.repoDir, 'worktree', 'remove', plan.dir])
  return { removed: true }
}

const SHA = /^[0-9a-f]{7,40}$/i
const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/

async function gitLine(repoDir, args) {
  const { stdout } = await run('git', ['-C', repoDir, ...args])
  return stdout.trim()
}

/**
 * The folder a session works in. A worktree project gets its own worktree, as before. An
 * in-place project gets the checkout itself: nothing is created, nothing is switched, and
 * the commit it started from is recorded so the session's own work can be told apart later.
 */
export async function prepareWorkspace(project, identifier, { attempt = 1 } = {}) {
  if (!isValidIdentifier(identifier)) {
    throw new Error(`ticket-desk: refusing unsafe ticket identifier ${JSON.stringify(identifier)}`)
  }
  if (project?.mode === 'workspace') {
    // An empty folder of the ticket's own. Repositories are brought in as the work calls for
    // them (`addRepoToTicket`), because which ones a ticket touches is not known until it is read.
    const plan = worktreePlan(project, identifier, { attempt })
    fs.mkdirSync(plan.dir, { recursive: true })
    return { ...plan, mode: 'workspace' }
  }
  if (project?.mode === 'in-place') {
    return {
      dir: project.repoDir,
      branch: await gitLine(project.repoDir, ['rev-parse', '--abbrev-ref', 'HEAD']),
      mode: 'in-place',
      startSha: await gitLine(project.repoDir, ['rev-parse', 'HEAD']),
    }
  }
  return { ...(await ensureWorktree(project, identifier, { attempt })), mode: 'worktree' }
}

/**
 * Gives a finished session's workspace back. An in-place project is never removed: it is the
 * person's own checkout, not something this daemon made.
 *
 * The session's own folder has the last word. `removeWorktree` works out where a worktree
 * ought to be from the project's current `worktreeRoot`, and that setting can be changed
 * between a session starting and closing: the computed folder would then be missing, which
 * reads as "already gone", and the real worktree — with whatever was never committed — would
 * be left on disk while the record said it had been removed.
 */
export async function releaseWorkspace(project, session, { dryRun = false } = {}) {
  if (project?.mode === 'in-place') {
    return { removed: false, reason: "it is the project's own checkout" }
  }
  if (project?.mode === 'workspace') return releaseTicketFolder(project, session, { dryRun })
  const attempt = Number(session?.attempt) || 1
  const stored = String(session?.dir ?? '').trim()
  if (stored) {
    const planned = worktreePlan(project, session?.identifier, { attempt }).dir
    if (path.resolve(stored) !== path.resolve(planned)) {
      return {
        removed: false,
        reason: `it is at ${stored}, and this project now keeps its copies in ${project?.worktreeRoot}`,
      }
    }
  }
  return removeWorktree(project, session?.identifier, { dryRun, attempt })
}

/** What the session committed: its own branch for a worktree, its own stretch of history in place. */
export async function sessionCommits(project, session) {
  if (project?.mode === 'workspace') return ticketCommits(project, session)
  let range
  let spread
  if (project?.mode === 'in-place') {
    const startSha = String(session?.startSha ?? '')
    if (!SHA.test(startSha)) {
      throw new Error('ticket-desk: this session has no usable startSha, so its commits cannot be listed')
    }
    range = `${startSha}..HEAD`
    spread = `${startSha}...HEAD`
  } else {
    const branch = String(session?.branch ?? '') || worktreePlan(project, session?.identifier, { attempt: Number(session?.attempt) || 1 }).branch
    const base = String(project?.baseBranch ?? '') || 'main'
    if (!BRANCH.test(branch) || !BRANCH.test(base)) {
      throw new Error(`ticket-desk: refusing unsafe branch name ${JSON.stringify(branch)}`)
    }
    range = `${base}..${branch}`
    spread = `${base}...${branch}`
  }
  try {
    const log = await run('git', ['-C', project.repoDir, 'log', '--format=%h %s', '-n', '100', range])
    const stat = await run('git', ['-C', project.repoDir, 'diff', '--shortstat', spread])
    return { commits: log.stdout.split('\n').filter(Boolean), diffStat: stat.stdout }
  } catch (error) {
    return { commits: [], diffStat: `(could not read the branch: ${error.message.split('\n')[0]})` }
  }
}

/* ----------------------------------------------------------------- workspace projects */

/**
 * A workspace project is a folder of many repositories that are worked on together. The folder
 * holds the owner's own checkouts, on whatever branches and in whatever state the owner left
 * them, so a session never works in it. Each ticket gets a folder of its own, and each
 * repository the ticket turns out to touch is brought in as a worktree of the owner's
 * repository, on the ticket's branch, cut from the project's base branch.
 */

const REPO_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/

/** A repository of the workspace, by its folder name. Never a path. */
function workspaceRepoDir(project, name) {
  const text = String(name ?? '')
  if (!REPO_NAME.test(text) || text === '.git') throw new Error(`ticket-desk: ${JSON.stringify(text)} is not a name a repository can have here`)
  const dir = path.join(project.repoDir, text)
  if (!fs.existsSync(path.join(dir, '.git'))) throw new Error(`ticket-desk: ${text} is not a repository of this workspace`)
  return dir
}

/** The repositories a workspace holds: its folders that are git checkouts, by name. */
export async function workspaceRepos(project) {
  let names
  try {
    names = fs.readdirSync(project.repoDir)
  } catch {
    return []
  }
  return names.filter((name) => REPO_NAME.test(name) && fs.existsSync(path.join(project.repoDir, name, '.git'))).sort()
}

/** The ticket's own folder, only ever the one this project's settings say it is. */
function ticketFolder(project, identifier, attempt = 1) {
  if (!isValidIdentifier(identifier)) {
    throw new Error(`ticket-desk: refusing unsafe ticket identifier ${JSON.stringify(identifier)}`)
  }
  return worktreePlan(project, identifier, { attempt })
}

/**
 * Where a ticket's copy of a repository is cut from: the remote's copy of the base branch when
 * the repository has one, because the owner's local branch is only as fresh as their last pull.
 */
async function baseRef(repoDir, base) {
  if (!BRANCH.test(base)) throw new Error(`ticket-desk: refusing unsafe branch name ${JSON.stringify(base)}`)
  for (const ref of [`origin/${base}`, base]) {
    try {
      await run('git', ['-C', repoDir, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`])
      return ref
    } catch {
      // Try the next one.
    }
  }
  throw new Error(`ticket-desk: ${path.basename(repoDir)} has no branch ${base} to start from`)
}

/**
 * Brings one repository into a ticket's folder. `fetch` first asks the remote for the base
 * branch, so the copy starts from what is there now; a repository with no remote, or a remote
 * that cannot be reached, starts from what this computer already has, and says so.
 */
export async function addRepoToTicket(project, identifier, name, { fetch = false, env, attempt = 1 } = {}) {
  const plan = ticketFolder(project, identifier, attempt)
  const repoDir = workspaceRepoDir(project, name)
  if (!fs.existsSync(plan.dir)) throw new Error(`ticket-desk: there is no folder for ${attemptName(identifier, attempt)}; the desk makes it when work starts`)
  const dir = path.join(plan.dir, name)
  const base = String(project?.baseBranch ?? '') || 'main'
  if (fs.existsSync(path.join(dir, '.git'))) {
    return { name, dir, branch: plan.branch, base: await baseRef(repoDir, base), created: false }
  }
  let fetched
  if (fetch) {
    try {
      await run('git', ['-C', repoDir, 'fetch', '--quiet', 'origin', base], { env, timeout: 120_000 })
      fetched = true
    } catch {
      fetched = false
    }
  }
  const from = await baseRef(repoDir, base)
  const args = (await branchExists(repoDir, plan.branch))
    ? ['-C', repoDir, 'worktree', 'add', dir, plan.branch]
    : ['-C', repoDir, 'worktree', 'add', '--no-track', '-b', plan.branch, dir, from]
  await run('git', args, { env })
  return { name, dir, branch: plan.branch, base: from, created: true, ...(fetched === undefined ? {} : { fetched }) }
}

/** The repositories a ticket has brought in so far, by name. */
export async function ticketRepos(project, session) {
  const dir = String(session?.dir ?? '')
  let names
  try {
    names = fs.readdirSync(dir)
  } catch {
    return []
  }
  return names.filter((name) => REPO_NAME.test(name) && fs.existsSync(path.join(dir, name, '.git'))).sort()
}

async function ticketCommits(project, session) {
  const branch = String(session?.branch ?? '') || worktreePlan(project, session?.identifier, { attempt: Number(session?.attempt) || 1 }).branch
  const base = String(project?.baseBranch ?? '') || 'main'
  if (!BRANCH.test(branch) || !BRANCH.test(base)) {
    throw new Error(`ticket-desk: refusing unsafe branch name ${JSON.stringify(branch)}`)
  }
  const repos = await ticketRepos(project, session)
  const commits = []
  const stats = []
  for (const name of repos) {
    try {
      const repoDir = workspaceRepoDir(project, name)
      const from = await baseRef(repoDir, base)
      const log = await run('git', ['-C', repoDir, 'log', '--format=%h %s', '-n', '100', `${from}..${branch}`])
      const stat = await run('git', ['-C', repoDir, 'diff', '--shortstat', `${from}...${branch}`])
      for (const line of log.stdout.split('\n').filter(Boolean)) commits.push(`${name}: ${line}`)
      if (stat.stdout.trim()) stats.push(`${name}: ${stat.stdout.trim()}`)
    } catch (error) {
      stats.push(`${name}: (could not read the branch: ${error.message.split('\n')[0]})`)
    }
  }
  return { commits, diffStat: stats.join('\n'), repos }
}

/**
 * Gives a ticket's folder back: each repository copy with nothing uncommitted is removed, and
 * the folder itself once it is empty. Anything that would be lost keeps what holds it, and the
 * reason names it. Branches and commits always stay in the owner's repositories.
 */
async function releaseTicketFolder(project, session, { dryRun = false } = {}) {
  const plan = ticketFolder(project, session?.identifier, Number(session?.attempt) || 1)
  const stored = String(session?.dir ?? '').trim() || plan.dir
  if (path.resolve(stored) !== path.resolve(plan.dir)) {
    return { removed: false, reason: `it is at ${stored}, and this project now keeps its tickets in ${project?.worktreeRoot}` }
  }
  if (!fs.existsSync(plan.dir)) return { removed: true }

  const kept = []
  for (const name of await ticketRepos(project, { dir: plan.dir })) {
    const dir = path.join(plan.dir, name)
    const { stdout } = await run('git', ['-C', dir, 'status', '--porcelain'])
    if (stdout.trim() !== '') {
      kept.push(`${name} has uncommitted changes`)
      continue
    }
    if (!dryRun) await run('git', ['-C', workspaceRepoDir(project, name), 'worktree', 'remove', dir])
  }
  // Whatever else is in the folder was put there by the session and belongs to nobody's history.
  const loose = fs.readdirSync(plan.dir).filter((name) => !fs.existsSync(path.join(plan.dir, name, '.git')))
  if (loose.length > 0) kept.push(`it holds files outside any repository (${loose.slice(0, 5).join(', ')})`)
  if (kept.length > 0) return { removed: false, reason: kept.join('; ') }
  if (!dryRun) fs.rmdirSync(plan.dir)
  return { removed: true }
}

/**
 * What a press of the ship button would hand over: each repository the session committed in,
 * with its branch and the exact commit at its tip. A repository that was brought in and not
 * changed has nothing to ship and is left out. A worktree project is its one repository.
 */
export async function shipTargets(project, session) {
  const branch = String(session?.branch ?? '') || worktreePlan(project, session?.identifier, { attempt: Number(session?.attempt) || 1 }).branch
  const base = String(project?.baseBranch ?? '') || 'main'
  if (!BRANCH.test(branch) || !BRANCH.test(base)) throw new Error(`ticket-desk: refusing unsafe branch name ${JSON.stringify(branch)}`)
  const named = project?.mode === 'workspace'
    ? (await ticketRepos(project, session)).map((name) => ({ name, repoDir: workspaceRepoDir(project, name) }))
    : [{ name: path.basename(String(project?.repoDir ?? '')), repoDir: project.repoDir }]
  const targets = []
  for (const { name, repoDir } of named) {
    let from = base
    if (project?.mode === 'workspace') from = await baseRef(repoDir, base)
    else if (project?.mode === 'in-place') {
      if (!SHA.test(String(session?.startSha ?? ''))) continue
      from = session.startSha
    }
    const tip = project?.mode === 'in-place' ? 'HEAD' : branch
    // After a ship, only what came since counts: a trunk that squashes never shows the ticket's
    // own commits, so measured from the base they would look unshipped for ever.
    const shipped = String(session?.shipped?.[name] ?? '')
    const since = SHA.test(shipped) ? shipped : from
    const log = await run('git', ['-C', repoDir, 'log', '--format=%h %s', '-n', '100', `${since}..${tip}`]).catch(() => ({ stdout: '' }))
    const commits = log.stdout.split('\n').filter(Boolean)
    if (commits.length === 0) continue
    targets.push({ name, repoDir, branch, base: from, sha: await gitLine(repoDir, ['rev-parse', tip]), commits, ...(since === shipped ? { shipped } : {}) })
  }
  return targets
}
