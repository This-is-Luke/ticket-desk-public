import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openStore } from '../lib/store.mjs'
import { loadProjects } from '../lib/projects.mjs'

const PROFILES = ['generic', 'node-web', 'unreal']
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ticket-desk-store-'))

function session(overrides = {}) {
  return {
    identifier: 'WS-7',
    sessionId: '0b6f4c1e-8f0a-4d3e-9c57-2a1d5e7b9f10',
    projectId: 'dawn-maps',
    channelId: 'C0DTDTDT',
    mode: 'in-place',
    startSha: 'a'.repeat(40),
    started: true,
    ...overrides,
  }
}

describe('store: each project remembers its own intake', () => {
  it('starts a project with no cursor and nothing seen', () => {
    const store = openStore(tmp())
    assert.deepEqual(store.getIntake('dawn-maps'), { cursor: null, seen: [] })
  })

  it('keeps the cursor and the seen ids across a restart, per project', () => {
    const dir = tmp()
    const store = openStore(dir)
    store.setIntake('dawn-maps', { cursor: '2026-11-28T10:00:00.000Z', seen: ['i1', 'i2'] })
    store.setIntake('windowshop', { cursor: '2026-11-27T09:00:00.000Z', seen: ['i3'] })

    const reopened = openStore(dir)
    assert.deepEqual(reopened.getIntake('dawn-maps'), {
      cursor: '2026-11-28T10:00:00.000Z',
      seen: ['i1', 'i2'],
    })
    assert.deepEqual(reopened.getIntake('windowshop'), {
      cursor: '2026-11-27T09:00:00.000Z',
      seen: ['i3'],
    })
    assert.deepEqual(reopened.getIntake('unknown'), { cursor: null, seen: [] })
  })

  it('keeps only the last five hundred seen ids, newest kept', () => {
    const store = openStore(tmp())
    const seen = Array.from({ length: 640 }, (_, index) => `i${index}`)
    store.setIntake('dawn-maps', { cursor: null, seen })
    const kept = store.getIntake('dawn-maps').seen
    assert.equal(kept.length, 500)
    assert.equal(kept[0], 'i140')
    assert.equal(kept.at(-1), 'i639')
  })

  it('hands back a copy, so a caller cannot change what is stored by accident', () => {
    const store = openStore(tmp())
    store.setIntake('dawn-maps', { cursor: 'c1', seen: ['i1'] })
    const intake = store.getIntake('dawn-maps')
    intake.seen.push('i2')
    intake.cursor = 'c2'
    assert.deepEqual(store.getIntake('dawn-maps'), { cursor: 'c1', seen: ['i1'] })
  })

  it('refuses an intake without a project, rather than writing it somewhere odd', () => {
    const store = openStore(tmp())
    assert.throws(() => store.setIntake('', { cursor: null, seen: [] }), /project/)
    assert.throws(() => store.setIntake(undefined, { cursor: null, seen: [] }), /project/)
    assert.throws(() => store.setIntake('#meta', { cursor: null, seen: [] }), /project/)
    assert.throws(() => store.getIntake(''), /project/)
    assert.throws(() => store.setIntake('dawn-maps', { cursor: null, seen: 'i1' }), /seen/)
  })

  it('keeps the intake out of the sessions, and the sessions out of the intake', () => {
    const dir = tmp()
    const store = openStore(dir)
    store.setIntake('dawn-maps', { cursor: 'c1', seen: ['i1'] })
    store.set('100.1', session())
    store.markMirrored('100.1')
    assert.equal(store.nextDirectIdentifier(), 'SLACK-1')

    const reopened = openStore(dir)
    assert.equal(reopened.get('100.1').projectId, 'dawn-maps')
    assert.deepEqual(reopened.getIntake('dawn-maps'), { cursor: 'c1', seen: ['i1'] })
    assert.equal(reopened.isMirrored('100.1'), true)
    assert.equal(reopened.nextDirectIdentifier(), 'SLACK-2')
    assert.equal(reopened.get('#meta'), null)
  })
})

describe('store: what one project may copy onto this PC in a day', () => {
  it('counts per project, starts again on a new day, and survives a restart', () => {
    // A card's files are fetched with nobody acting, so the daemon asks the store what one
    // project's tickets have already put here today before fetching the next file.
    const dir = tmp()
    const store = openStore(dir)
    assert.equal(store.attachmentBytesOn('dawn-maps', '2026-11-28'), 0)

    assert.equal(store.addAttachmentBytes('dawn-maps', '2026-11-28', 1000), 1000)
    assert.equal(store.addAttachmentBytes('dawn-maps', '2026-11-28', 500), 1500)
    assert.equal(store.attachmentBytesOn('dawn-maps', '2026-11-28'), 1500)
    assert.equal(store.attachmentBytesOn('windowshop', '2026-11-28'), 0, 'per project')
    assert.equal(store.attachmentBytesOn('dawn-maps', '2026-11-29'), 0, 'per day')

    assert.equal(openStore(dir).attachmentBytesOn('dawn-maps', '2026-11-28'), 1500)
    assert.equal(store.addAttachmentBytes('dawn-maps', '2026-11-29', 10), 10, 'the day turns')
    assert.throws(() => store.addAttachmentBytes('#meta', '2026-11-29', 1), /project/)
  })
})

describe('store: which sessions are still open', () => {
  it('names the identifier of every open session, and no closed one', () => {
    const store = openStore(tmp())
    store.set('100.1', session({ identifier: 'DT-4' }))
    store.set('100.2', session({ identifier: 'DT-5', closed: true }))
    store.set('100.3', session({ identifier: 'WS-7', projectId: 'windowshop', mode: 'worktree' }))
    store.markMirrored('100.9')
    assert.deepEqual([...store.openIdentifiers()].sort(), ['DT-4', 'WS-7'])
  })
})

describe('store: who is holding an in-place project', () => {
  it('names the thread of the open session that holds it', () => {
    const store = openStore(tmp())
    store.set('100.1', session())
    assert.equal(store.inPlaceHolder('dawn-maps'), '100.1')
    assert.equal(store.inPlaceHolder('windowshop'), null)
    assert.equal(store.inPlaceHolder(''), null)
  })

  it('lets go once the session is closed', () => {
    const store = openStore(tmp())
    store.set('100.1', session())
    store.set('100.1', { ...session(), closed: true, closedAt: '2026-11-28T10:15:00.000Z' })
    assert.equal(store.inPlaceHolder('dawn-maps'), null)
  })

  it('holds it for a session that never started, and ignores a worktree session', () => {
    // lib/store.mjs contract: the holder is an open in-place session, started or not. A first
    // turn that never finished still owns the checkout; `close` is what gives it back.
    const store = openStore(tmp())
    store.set('100.1', session({ started: false }))
    store.set('100.2', session({ projectId: 'windowshop', mode: 'worktree', startSha: undefined }))
    assert.equal(store.inPlaceHolder('dawn-maps'), '100.1')
    assert.equal(store.inPlaceHolder('windowshop'), null)
  })

  it('keeps the thread that took it first while it is still open', () => {
    const store = openStore(tmp())
    store.set('100.1', session())
    store.set('100.2', session({ identifier: 'DT-9' }))
    assert.equal(store.inPlaceHolder('dawn-maps'), '100.1')
  })
})

describe('store: a session stored before projects existed', () => {
  it('is resolved by its identifier: the legacy desk has one project', () => {
    const store = openStore(tmp())
    store.set('100.1', { identifier: 'WS-7', sessionId: 'x', started: true })
    const registry = loadProjects({
      file: path.join(tmp(), 'absent.json'),
      legacyEnv: {
        SLACK_CHANNEL_ID: 'C0TICKETS',
        TICKET_REPO_DIR: '/repo',
        TICKET_WORKTREE_ROOT: '/trees',
      },
      profileNames: PROFILES,
    })
    const stored = store.get('100.1')
    assert.equal(stored.projectId, undefined)
    assert.equal(registry.forIdentifier(stored.identifier).id, 'default')
  })

  it('is resolved by its team key once a projects file exists', () => {
    const dir = tmp()
    const file = path.join(dir, 'projects.json')
    fs.writeFileSync(
      file,
      JSON.stringify({
        projects: [
          {
            id: 'windowshop',
            name: 'WindowShop',
            channelId: 'C0WCWCWC',
            repoDir: '/abs/windowshop',
            worktreeRoot: '/abs/trees',
            intake: { kind: 'webhook', teamKeys: ['WS'] },
          },
        ],
      })
    )
    const store = openStore(dir)
    store.set('100.1', { identifier: 'WS-7', sessionId: 'x', started: true })
    const registry = loadProjects({ file, legacyEnv: {}, profileNames: PROFILES })
    assert.equal(registry.forIdentifier(store.get('100.1').identifier).id, 'windowshop')
    assert.equal(registry.forIdentifier('SLACK-3'), null, 'a direct session has no team key')
  })
})
