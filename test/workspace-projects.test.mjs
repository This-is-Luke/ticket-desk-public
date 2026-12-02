import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { addRepoToTicket, prepareWorkspace, releaseWorkspace, sessionCommits, ticketRepos, workspaceRepos } from '../lib/worktree.mjs'
import { validateProjects } from '../lib/projects.mjs'

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { stdio: 'pipe' }).toString().trim()

/** A folder of two repos with a `trunk` branch each, a third folder that is not a repo, and a place for tickets. */
function workspace() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ticket-desk-ws-')))
  const repos = path.join(root, 'repos')
  for (const name of ['api', 'web']) {
    const dir = path.join(repos, name)
    fs.mkdirSync(dir, { recursive: true })
    execFileSync('git', ['init', '-q', '-b', 'trunk', dir])
    git(dir, 'config', 'user.email', 'test@example.com')
    git(dir, 'config', 'user.name', 'Test')
    fs.writeFileSync(path.join(dir, 'a.txt'), `${name}\n`)
    git(dir, 'add', '.')
    git(dir, 'commit', '-q', '-m', `first ${name}`)
  }
  fs.mkdirSync(path.join(repos, 'notes'))
  const project = { id: 'alpha', name: 'Alpha', repoDir: repos, mode: 'workspace', worktreeRoot: path.join(root, 'tickets'), baseBranch: 'trunk' }
  return { root, repos, project }
}

const commitIn = (dir, file, message) => {
  git(dir, 'config', 'user.email', 'test@example.com')
  git(dir, 'config', 'user.name', 'Test')
  fs.writeFileSync(path.join(dir, file), 'x\n')
  git(dir, 'add', '.')
  git(dir, 'commit', '-q', '-m', message)
}

test('settings: a workspace project needs a place for tickets that is not inside the workspace', () => {
  const base = { id: 'alpha', name: 'Alpha', channelId: 'C0123ABCD', repoDir: '/abs/repos', mode: 'workspace', worktreeRoot: '/abs/tickets', baseBranch: 'trunk' }
  const check = (overrides) => validateProjects([{ ...base, ...overrides }], { profileNames: ['generic'] })[0]
  assert.equal(check({}).mode, 'workspace')
  assert.throws(() => check({ worktreeRoot: undefined }), /worktreeRoot must be an absolute path/)
  assert.throws(() => check({ worktreeRoot: '/abs/repos/tickets' }), /must not be inside repoDir/)
  assert.throws(() => check({ worktreeRoot: '/abs/repos' }), /must not be inside repoDir/)
  assert.throws(() => check({ release: true }), /release/)
  assert.throws(() => check({ mode: 'everything' }), /mode must be/)
})

test('a ticket starts with an empty folder of its own, and the workspace lists its repositories', async () => {
  const { project, repos } = workspace()
  const plan = await prepareWorkspace(project, 'ABC-7')
  assert.deepEqual(plan, { dir: path.join(project.worktreeRoot, 'ABC-7'), branch: 'ticket/abc-7', mode: 'workspace' })
  assert.deepEqual(fs.readdirSync(plan.dir), [])
  assert.deepEqual(await workspaceRepos(project), ['api', 'web'])
  assert.deepEqual(await ticketRepos(project, { dir: plan.dir }), [])
  // Asking again changes nothing, and the owner's checkouts were never touched.
  assert.deepEqual(await prepareWorkspace(project, 'ABC-7'), plan)
  assert.equal(git(path.join(repos, 'api'), 'rev-parse', '--abbrev-ref', 'HEAD'), 'trunk')
})

test('a repository is brought into the ticket as its own copy on the ticket branch, cut from the base', async () => {
  const { project, repos } = workspace()
  const plan = await prepareWorkspace(project, 'ABC-7')
  // The owner's checkout is somewhere else entirely, with work nobody has committed.
  git(path.join(repos, 'api'), 'switch', '-q', '-c', 'owner-wip')
  fs.writeFileSync(path.join(repos, 'api', 'wip.txt'), 'mine\n')

  const added = await addRepoToTicket(project, 'ABC-7', 'api')
  assert.deepEqual(added, { name: 'api', dir: path.join(plan.dir, 'api'), branch: 'ticket/abc-7', base: 'trunk', created: true })
  assert.equal(git(added.dir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'ticket/abc-7')
  assert.equal(git(added.dir, 'rev-parse', 'HEAD'), git(path.join(repos, 'api'), 'rev-parse', 'trunk'))
  assert.equal(fs.existsSync(path.join(added.dir, 'wip.txt')), false)
  assert.equal(git(path.join(repos, 'api'), 'rev-parse', '--abbrev-ref', 'HEAD'), 'owner-wip')
  assert.equal(fs.readFileSync(path.join(repos, 'api', 'wip.txt'), 'utf8'), 'mine\n')

  assert.equal((await addRepoToTicket(project, 'ABC-7', 'api')).created, false)
  assert.deepEqual(await ticketRepos(project, { dir: plan.dir }), ['api'])
})

test('only a repository of the workspace, named plainly, can be brought in', async () => {
  const { project } = workspace()
  await prepareWorkspace(project, 'ABC-7')
  for (const name of ['../api', 'api/../web', '/etc', 'notes', 'missing', '', '.git', '-x']) {
    await assert.rejects(addRepoToTicket(project, 'ABC-7', name), /not a repository of this workspace|not a name/, name)
  }
  await assert.rejects(addRepoToTicket(project, '../x', 'api'), /unsafe ticket identifier/)
  await assert.rejects(addRepoToTicket(project, 'ABC-9', 'api'), /no folder for ABC-9/)
})

test('the base is the remote\'s copy of the branch when there is one, which is newer than the local one', async () => {
  const { project, repos, root } = workspace()
  const upstream = path.join(root, 'upstream-api.git')
  execFileSync('git', ['clone', '-q', '--bare', path.join(repos, 'api'), upstream])
  git(path.join(repos, 'api'), 'remote', 'add', 'origin', upstream)
  git(path.join(repos, 'api'), 'fetch', '-q', 'origin')
  // Someone else lands a commit upstream; the local trunk does not have it yet.
  const other = path.join(root, 'other')
  execFileSync('git', ['clone', '-q', upstream, other], { stdio: 'pipe' })
  commitIn(other, 'new.txt', 'landed upstream')
  git(other, 'push', '-q', 'origin', 'trunk')

  await prepareWorkspace(project, 'ABC-7')
  // Asked to fetch, the copy starts from what the remote has now, not from the last pull.
  const added = await addRepoToTicket(project, 'ABC-7', 'api', { fetch: true })
  assert.equal(added.base, 'origin/trunk')
  assert.equal(added.fetched, true)
  assert.equal(fs.existsSync(path.join(added.dir, 'new.txt')), true)
  // A repository with no remote says the fetch did not happen and starts from the local branch.
  const local = await addRepoToTicket(project, 'ABC-7', 'web', { fetch: true })
  assert.deepEqual([local.base, local.fetched], ['trunk', false])
})

test('commits are reported per repository, against each one\'s base', async () => {
  const { project } = workspace()
  const plan = await prepareWorkspace(project, 'ABC-7')
  const session = { identifier: 'ABC-7', dir: plan.dir, branch: plan.branch, mode: 'workspace' }
  assert.deepEqual((await sessionCommits(project, session)).commits, [])
  const api = await addRepoToTicket(project, 'ABC-7', 'api')
  const web = await addRepoToTicket(project, 'ABC-7', 'web')
  commitIn(api.dir, 'b.txt', 'api change')
  commitIn(web.dir, 'c.txt', 'web change one')
  commitIn(web.dir, 'd.txt', 'web change two')
  const work = await sessionCommits(project, session)
  assert.equal(work.commits.length, 3)
  assert.match(work.commits[0], /^api: [0-9a-f]{7,} api change$/)
  assert.match(work.commits[1], /^web: [0-9a-f]{7,} web change two$/)
  assert.match(work.diffStat, /api: 1 file changed/)
  assert.match(work.diffStat, /web: 2 files changed/)
  assert.deepEqual(work.repos, ['api', 'web'])
})

test('closing removes each clean copy and keeps any with work that was never committed', async () => {
  const { project, repos } = workspace()
  const plan = await prepareWorkspace(project, 'ABC-7')
  const session = { identifier: 'ABC-7', dir: plan.dir, branch: plan.branch, mode: 'workspace' }
  const api = await addRepoToTicket(project, 'ABC-7', 'api')
  const web = await addRepoToTicket(project, 'ABC-7', 'web')
  commitIn(api.dir, 'b.txt', 'api change')
  fs.writeFileSync(path.join(web.dir, 'loose.txt'), 'not committed\n')

  const dry = await releaseWorkspace(project, session, { dryRun: true })
  assert.equal(dry.removed, false)
  assert.equal(fs.existsSync(api.dir), true)

  const real = await releaseWorkspace(project, session)
  assert.equal(real.removed, false)
  assert.match(real.reason, /web has uncommitted changes/)
  assert.equal(fs.existsSync(api.dir), false)
  assert.equal(fs.readFileSync(path.join(web.dir, 'loose.txt'), 'utf8'), 'not committed\n')
  // The branch and its commit stay in the owner's repository.
  assert.match(git(path.join(repos, 'api'), 'log', '--format=%s', '-1', 'ticket/abc-7'), /api change/)

  fs.rmSync(path.join(web.dir, 'loose.txt'))
  const done = await releaseWorkspace(project, session)
  assert.deepEqual(done, { removed: true })
  assert.equal(fs.existsSync(plan.dir), false)
})

test('closing never removes a folder that is not this project\'s ticket folder', async () => {
  const { project, root } = workspace()
  const elsewhere = path.join(root, 'elsewhere')
  fs.mkdirSync(elsewhere)
  const result = await releaseWorkspace(project, { identifier: 'ABC-7', dir: elsewhere, mode: 'workspace' })
  assert.equal(result.removed, false)
  assert.equal(fs.existsSync(elsewhere), true)
})

test('a file the session left loose in the ticket folder keeps the folder', async () => {
  const { project } = workspace()
  const plan = await prepareWorkspace(project, 'ABC-7')
  fs.writeFileSync(path.join(plan.dir, 'notes.md'), 'scratch\n')
  const result = await releaseWorkspace(project, { identifier: 'ABC-7', dir: plan.dir, mode: 'workspace' })
  assert.equal(result.removed, false)
  assert.match(result.reason, /notes\.md/)
  assert.equal(fs.existsSync(path.join(plan.dir, 'notes.md')), true)
})
