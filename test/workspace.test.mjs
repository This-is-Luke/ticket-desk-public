import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  ensureWorktree,
  prepareWorkspace,
  releaseWorkspace,
  sessionCommits,
  worktreePlan,
} from '../lib/worktree.mjs'

/** A real repository on disk: these functions are only worth testing against real git. */
function repo({ mode = 'worktree', branch = 'main' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ticket-desk-workspace-'))
  const repoDir = path.join(root, 'repo')
  fs.mkdirSync(repoDir)
  const git = (...args) => String(execFileSync('git', ['-C', repoDir, ...args], { stdio: 'pipe' }))
  git('init', '-q', '-b', branch)
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'Test')
  fs.writeFileSync(path.join(repoDir, 'a.txt'), 'a\n')
  git('add', '.')
  git('commit', '-q', '-m', 'first')
  const project = {
    id: mode === 'in-place' ? 'dawn-maps' : 'windowshop',
    name: mode === 'in-place' ? 'Dawn Maps' : 'WindowShop',
    repoDir,
    mode,
    baseBranch: branch,
    ...(mode === 'worktree' ? { worktreeRoot: path.join(root, 'trees') } : {}),
  }
  const commit = (file, message) => {
    fs.writeFileSync(path.join(repoDir, file), `${message}\n`)
    git('add', '.')
    git('commit', '-q', '-m', message)
    return git('rev-parse', 'HEAD').trim()
  }
  return { project, git, commit }
}

describe('workspace: a worktree project works exactly as before', () => {
  it('prepares the ticket worktree and says which mode it is in', async () => {
    const { project } = repo()
    const space = await prepareWorkspace(project, 'WS-7')
    assert.equal(space.dir, worktreePlan(project, 'WS-7').dir)
    assert.equal(space.branch, 'ticket/ws-7')
    assert.equal(space.mode, 'worktree')
    assert.equal(space.startSha, undefined)
    assert.ok(fs.existsSync(path.join(space.dir, '.git')))
  })

  it('removes a clean worktree on release and keeps the branch', async () => {
    const { project, git } = repo()
    const space = await prepareWorkspace(project, 'WS-7')
    const released = await releaseWorkspace(project, { identifier: 'WS-7', branch: space.branch }, {})
    assert.deepEqual(released, { removed: true })
    assert.equal(fs.existsSync(space.dir), false)
    assert.match(git('branch', '--list', 'ticket/ws-7'), /ticket\/ws-7/)
  })

  it('keeps a worktree with uncommitted work, and a dry run changes nothing', async () => {
    const { project } = repo()
    const space = await prepareWorkspace(project, 'WS-8')
    const dry = await releaseWorkspace(project, { identifier: 'WS-8' }, { dryRun: true })
    assert.deepEqual(dry, { removed: true })
    assert.ok(fs.existsSync(space.dir), 'a dry run must not remove anything')
    fs.writeFileSync(path.join(space.dir, 'draft.txt'), 'not committed\n')
    const kept = await releaseWorkspace(project, { identifier: 'WS-8' }, {})
    assert.equal(kept.removed, false)
    assert.match(kept.reason, /uncommitted/)
  })

  it('lists what the session committed on its own branch', async () => {
    const { project } = repo()
    const space = await prepareWorkspace(project, 'WS-9')
    const git = (...args) => execFileSync('git', ['-C', space.dir, ...args], { stdio: 'pipe' })
    fs.writeFileSync(path.join(space.dir, 'b.txt'), 'b\n')
    git('add', '.')
    git('commit', '-q', '-m', 'the ticket work')
    const work = await sessionCommits(project, { identifier: 'WS-9', branch: space.branch })
    assert.equal(work.commits.length, 1)
    assert.match(work.commits[0], /the ticket work/)
    assert.match(work.diffStat, /1 file changed/)
  })

  it('refuses to report a removal when the session worked somewhere else', async () => {
    // lib/worktree.mjs: worktreeRoot can be changed between a session starting and closing.
    // The folder worked out from the new setting is simply missing, which reads as "already
    // gone", and the record would say a worktree was removed that is still sitting there.
    const { project } = repo()
    const space = await prepareWorkspace(project, 'WS-11')
    const moved = { ...project, worktreeRoot: path.join(project.worktreeRoot, 'elsewhere') }
    const session = { identifier: 'WS-11', dir: space.dir, branch: space.branch }
    for (const options of [{ dryRun: true }, {}]) {
      const released = await releaseWorkspace(moved, session, options)
      assert.equal(released.removed, false, 'nothing was removed, so nothing may be reported')
      assert.match(released.reason, /elsewhere|keeps its copies/)
    }
    assert.ok(fs.existsSync(space.dir), 'the real worktree is still there')

    // With the project as it was, that same session releases as it always did.
    assert.deepEqual(await releaseWorkspace(project, session, {}), { removed: true })
    assert.equal(fs.existsSync(space.dir), false)
  })

  it('refuses an unsafe identifier rather than touching anything', async () => {
    const { project } = repo()
    await assert.rejects(prepareWorkspace(project, '../../etc'), /identifier/)
    await assert.rejects(releaseWorkspace(project, { identifier: '../../etc' }, {}), /unsafe|identifier/)
  })

  it('still answers the old calls with the old arguments', async () => {
    const { project } = repo()
    const plan = await ensureWorktree(project, 'WS-10')
    assert.equal(plan.branch, 'ticket/ws-10')
  })
})

describe('workspace: an in-place project is the checkout itself', () => {
  it('reports the repository, the branch it found, and where it started', async () => {
    const { project, git } = repo({ mode: 'in-place', branch: 'trunk' })
    const head = git('rev-parse', 'HEAD').trim()
    const space = await prepareWorkspace(project, 'DT-4')
    assert.equal(space.dir, project.repoDir)
    assert.equal(space.branch, 'trunk')
    assert.equal(space.mode, 'in-place')
    assert.equal(space.startSha, head)
  })

  it('creates no branch, switches no branch, and makes no worktree', async () => {
    const { project, git } = repo({ mode: 'in-place', branch: 'trunk' })
    const before = git('branch', '--list')
    await prepareWorkspace(project, 'DT-4')
    await prepareWorkspace(project, 'DT-5')
    assert.equal(git('branch', '--list'), before)
    assert.equal(git('rev-parse', '--abbrev-ref', 'HEAD').trim(), 'trunk')
    assert.equal(git('worktree', 'list').trim().split('\n').length, 1)
  })

  it('lists the commits made since the session started, not the whole history', async () => {
    const { project, commit } = repo({ mode: 'in-place' })
    const space = await prepareWorkspace(project, 'DT-6')
    commit('b.txt', 'during the session')
    const work = await sessionCommits(project, { ...space, identifier: 'DT-6' })
    assert.equal(work.commits.length, 1)
    assert.match(work.commits[0], /during the session/)
    assert.equal(/first/.test(work.commits[0]), false)
    assert.match(work.diffStat, /1 file changed/)
  })

  it('has nothing to report when the session committed nothing', async () => {
    const { project } = repo({ mode: 'in-place' })
    const space = await prepareWorkspace(project, 'DT-7')
    const work = await sessionCommits(project, { ...space, identifier: 'DT-7' })
    assert.deepEqual(work.commits, [])
  })

  it('says so plainly when the starting point cannot be read', async () => {
    const { project } = repo({ mode: 'in-place' })
    const work = await sessionCommits(project, { startSha: 'abc1234', identifier: 'DT-8' })
    assert.deepEqual(work.commits, [])
    assert.match(work.diffStat, /could not read/)
    await assert.rejects(
      sessionCommits(project, { startSha: 'HEAD; rm -rf ~', identifier: 'DT-8' }),
      /startSha/
    )
  })

  it('never removes the checkout, on a dry run or a real one', async () => {
    const { project } = repo({ mode: 'in-place' })
    const space = await prepareWorkspace(project, 'DT-9')
    for (const options of [{}, { dryRun: true }, { dryRun: false }]) {
      const released = await releaseWorkspace(project, { ...space, identifier: 'DT-9' }, options)
      assert.equal(released.removed, false)
      assert.match(released.reason, /own checkout/)
    }
    assert.ok(fs.existsSync(path.join(project.repoDir, '.git')))
    assert.ok(fs.existsSync(path.join(project.repoDir, 'a.txt')))
  })
})
