import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PROFILE_NAMES } from '../lib/profile.mjs'
import { loadProjects } from '../lib/projects.mjs'
import { openStore } from '../lib/store.mjs'
import { cutReport, inPlaceConflict, reopenAttempt, reopenedSession, resolveProject } from '../lib/sessions.mjs'
import { worktreePlan } from '../lib/worktree.mjs'

const repoRoot = path.resolve(import.meta.dirname, '..')
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ticket-desk-wiring-'))

function registry(projects) {
  const file = path.join(tmp(), 'projects.json')
  fs.writeFileSync(file, JSON.stringify({ projects }))
  return loadProjects({ file, profileNames: PROFILE_NAMES })
}

const WINDOWSHOP = {
  id: 'windowshop',
  name: 'WindowShop',
  channelId: 'C0WINDOWSHOP',
  repoDir: '/repo/windowshop',
  mode: 'worktree',
  worktreeRoot: '/trees/windowshop',
  intake: { kind: 'webhook', teamKeys: ['WS'] },
  profile: 'node-web',
}
const DAWN_MAPS = {
  id: 'dawn-maps',
  name: 'Dawn Maps',
  channelId: 'C0DAWNMAPS',
  repoDir: '/repo/dawn-maps',
  mode: 'in-place',
  intake: { kind: 'poll', teamKey: 'DT', linearProject: 'Dawn Maps' },
  profile: 'unreal',
}

describe('wiring: which project a thread belongs to', () => {
  const projects = registry([WINDOWSHOP, DAWN_MAPS])

  it('believes the session itself first', () => {
    const session = { identifier: 'WS-7', projectId: 'dawn-maps' }
    assert.equal(resolveProject(projects, { session, projectId: 'windowshop' }).id, 'dawn-maps')
  })

  it('uses the channel the request came from when the session names no project', () => {
    const session = { identifier: 'SLACK-3' }
    assert.equal(resolveProject(projects, { session, projectId: 'dawn-maps' }).id, 'dawn-maps')
  })

  it('falls back to the identifier for a session stored before projects existed', () => {
    assert.equal(resolveProject(projects, { session: { identifier: 'WS-12' } }).id, 'windowshop')
    assert.equal(resolveProject(projects, { identifier: 'WS-12' }).id, 'windowshop')
  })

  it('places such a session by its identifier, not by the channel it is read in', () => {
    // docs/design.md, lib/store.mjs: a session with no projectId belongs to the project
    // `forIdentifier` returns. The daemon always has a channel to offer as well, and that
    // answer used to win — closing an old WS thread from another channel would have released a
    // worktree and listed commits against the wrong repository.
    const session = { identifier: 'WS-7' }
    assert.equal(resolveProject(projects, { session, projectId: 'dawn-maps' }).id, 'windowshop')
    // A session named after no team — a SLACK-N one from that era — has only the channel.
    assert.equal(resolveProject(projects, { session: { identifier: 'SLACK-3' }, projectId: 'dawn-maps' }).id, 'dawn-maps')
  })

  it('answers null rather than guessing', () => {
    assert.equal(resolveProject(projects, { session: { projectId: 'gone' } }), null)
    assert.equal(resolveProject(projects, { identifier: 'DT-4' }), null)
    assert.equal(resolveProject(projects, {}), null)
    assert.equal(resolveProject(null, { projectId: 'windowshop' }), null)
  })

  it('resolves every identifier to the one project of a legacy desk', () => {
    const legacy = loadProjects({
      file: path.join(tmp(), 'no-such-projects.json'),
      legacyEnv: {
        SLACK_CHANNEL_ID: 'C0TICKETS',
        TICKET_REPO_DIR: '/repo',
        TICKET_WORKTREE_ROOT: '/trees',
      },
      profileNames: PROFILE_NAMES,
    })
    assert.equal(resolveProject(legacy, { session: { identifier: 'WS-7' } }).id, 'default')
    assert.equal(resolveProject(legacy, { session: { identifier: 'SLACK-3' } }).id, 'default')
  })
})

describe('wiring: an in-place project takes one session at a time', () => {
  const projects = registry([WINDOWSHOP, DAWN_MAPS])
  const dawnMaps = projects.byId('dawn-maps')
  const held = (store) => ({ identifier: 'DT-4', projectId: 'dawn-maps', mode: 'in-place', started: true, ...store })

  it('never holds back a worktree project', () => {
    const store = openStore(tmp())
    store.set('100.1', held({ identifier: 'WS-7', projectId: 'windowshop', mode: 'worktree' }))
    assert.equal(inPlaceConflict(store, projects.byId('windowshop'), '200.2'), null)
  })

  it('names the session holding it, and the thread it is in', () => {
    const store = openStore(tmp())
    store.set('100.1', held())
    assert.deepEqual(inPlaceConflict(store, dawnMaps, '200.2'), { threadTs: '100.1', identifier: 'DT-4' })
  })

  it('lets the thread that holds it carry on', () => {
    const store = openStore(tmp())
    store.set('100.1', held())
    assert.equal(inPlaceConflict(store, dawnMaps, '100.1'), null)
  })

  it('lets go once that session is closed, and only then', () => {
    const store = openStore(tmp())
    store.set('100.1', held({ closed: true }))
    assert.equal(inPlaceConflict(store, dawnMaps, '200.2'), null)
  })

  it('holds the project for a session whose first turn never finished', () => {
    // lib/store.mjs contract: the holder is an open session, started or not. `started` is only
    // set after the first turn returns, so a desk restarted mid-turn would otherwise leave the
    // checkout unheld and let a second session commit on top of the first one's work.
    const store = openStore(tmp())
    store.set('100.2', held({ identifier: 'DT-5', started: false }))
    assert.deepEqual(inPlaceConflict(store, dawnMaps, '200.2'), {
      threadTs: '100.2',
      identifier: 'DT-5',
    })
    assert.equal(store.inPlaceHolder('dawn-maps'), '100.2')
  })

  it('counts a thread that claimed it in this process but has not started yet', () => {
    const store = openStore(tmp())
    assert.deepEqual(inPlaceConflict(store, dawnMaps, '200.2', ['100.1']), {
      threadTs: '100.1',
      identifier: 'another session',
    })
    assert.equal(inPlaceConflict(store, dawnMaps, '100.1', ['100.1']), null)
  })
})

describe('wiring: the report kept on a session', () => {
  it('keeps four thousand characters and no more', () => {
    assert.equal(cutReport('x'.repeat(5000)).length, 4000)
    assert.equal(cutReport('short'), 'short')
    assert.equal(cutReport(undefined), '')
    assert.equal(cutReport('x'.repeat(9), 4), 'xxxx')
  })
})

describe('wiring: reopening a closed thread', () => {
  // A thread can be reopened after QA has already sent the task back once, and then the
  // session is on attempt 2: its folder is PROJ-12-attempt-2 and its branch
  // ticket/proj-12-attempt-2. Preparing the first attempt's workspace instead would put a
  // copy of the branch QA rejected on disk and leave the session pointing at a folder the
  // close removed, so the next turn would have nowhere to run.
  it('knows which attempt a session is on, saying 1 when it says nothing', () => {
    assert.equal(reopenAttempt({ identifier: 'PROJ-12' }), 1)
    assert.equal(reopenAttempt({ identifier: 'PROJ-12', attempt: 1 }), 1)
    assert.equal(reopenAttempt({ identifier: 'PROJ-12', attempt: 3 }), 3)
    assert.equal(reopenAttempt(null), 1)
  })

  it('stores the folder and branch it really prepared', () => {
    const session = {
      identifier: 'PROJ-12',
      attempt: 2,
      mode: 'worktree',
      dir: '/trees/garden/PROJ-12-attempt-2',
      branch: 'ticket/proj-12-attempt-2',
      closed: true,
      closedAt: '2026-11-30T10:00:00.000Z',
    }
    const plan = worktreePlan({ worktreeRoot: '/trees/garden' }, session.identifier, { attempt: reopenAttempt(session) })
    const next = reopenedSession(session, { ...plan, mode: 'worktree' })
    assert.equal('closed' in next, false)
    assert.equal('closedAt' in next, false)
    assert.equal(next.dir, '/trees/garden/PROJ-12-attempt-2')
    assert.equal(next.branch, 'ticket/proj-12-attempt-2')
    assert.equal(next.identifier, 'PROJ-12')
    assert.equal(next.attempt, 2)
  })

  it('starts an in-place session again from where the checkout stands now', () => {
    const next = reopenedSession(
      { identifier: 'PROJ-12', mode: 'in-place', dir: '/repos/dawn-maps', branch: 'old-branch', startSha: 'a'.repeat(40), closed: true },
      { dir: '/repos/dawn-maps', branch: 'main', mode: 'in-place', startSha: 'b'.repeat(40) }
    )
    assert.equal(next.branch, 'main')
    assert.equal(next.startSha, 'b'.repeat(40))
    assert.equal(next.dir, '/repos/dawn-maps')
  })

  it('is how the daemon reopens, so the two cannot disagree', () => {
    const source = fs.readFileSync(path.join(repoRoot, 'daemon.mjs'), 'utf8')
    assert.match(source, /prepareWorkspace\(owner, session\.identifier, \{ attempt: reopenAttempt\(session\) \}\)/)
    assert.match(source, /reopenedSession\(session, plan\)/)
  })
})

describe('wiring: the daemon itself', () => {
  it('parses, and so does the command line', () => {
    execFileSync(process.execPath, ['--check', 'daemon.mjs'], { cwd: repoRoot, stdio: 'pipe' })
    execFileSync(process.execPath, ['--check', 'bin/ticket-desk.mjs'], { cwd: repoRoot, stdio: 'pipe' })
  })

  it('takes every channel and repository from a project, never from a legacy global', () => {
    // lib/config.mjs: channelId, repoDir, worktreeRoot and baseBranch remain only in legacy
    // mode and no new code may read them. The daemon is new code throughout.
    const source = fs.readFileSync(path.join(repoRoot, 'daemon.mjs'), 'utf8')
    for (const global of ['config.channelId', 'config.repoDir', 'config.worktreeRoot', 'config.baseBranch']) {
      assert.equal(source.includes(global), false, `daemon.mjs must not read ${global}`)
    }
  })

  it('prints its usage and stops cleanly when asked for help', () => {
    const usage = execFileSync(process.execPath, ['bin/ticket-desk.mjs', '--help'], {
      cwd: repoRoot,
      stdio: 'pipe',
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '', HOME: tmp() },
    })
    assert.match(usage, /ticket-desk setup/)
    assert.match(usage, /ticket-desk doctor/)
    assert.match(usage, /ticket-desk run/)
  })
})
