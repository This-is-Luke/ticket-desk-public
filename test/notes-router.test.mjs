import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadConfig } from '../lib/config.mjs'
import { routeInteraction, routeMessage } from '../lib/router.mjs'
import { openStore } from '../lib/store.mjs'

const BOT = 'B0DESK'
const DESK = 'UDESKAAA'
const LEON = 'ULEONAAA'

const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ticket-desk-notes-router-')), 'projects.json')
fs.writeFileSync(
  file,
  JSON.stringify({
    projects: [
      { id: 'shop', name: 'Shop', channelId: 'C0SHOPSHOP', repoDir: '/abs/shop', mode: 'in-place', approvers: [LEON] },
      { id: 'other', name: 'Other', channelId: 'C0OTHER01', repoDir: '/abs/other', mode: 'in-place' },
    ],
  })
)
const env = { SLACK_APP_TOKEN: 'xapp-1-test', SLACK_BOT_TOKEN: 'xoxb-test', SLACK_ALLOWED_USER_IDS: DESK, TICKET_PROJECTS_FILE: file }
const off = loadConfig(env)
const on = loadConfig({ ...env, TICKET_NOTES_MODEL: 'test-model' })

const message = (overrides = {}) => ({ type: 'message', channel: 'C0SHOPSHOP', user: LEON, ts: '100.1', text: 'note: fix the footer', ...overrides })
const press = ({ user = LEON, channel = 'C0SHOPSHOP', actionId = 'note_start', value = 'NOTE-3' } = {}) => ({
  type: 'block_actions',
  user: { id: user },
  channel: { id: channel },
  message: { ts: '222.333' },
  actions: [{ action_id: actionId, value }],
})

describe('router: notes are off unless configured', () => {
  it('treats `note:` as an ordinary message when notes are off', () => {
    assert.deepEqual(routeMessage(off, message(), { botId: BOT }), {
      kind: 'direct',
      threadTs: '100.1',
      text: 'note: fix the footer',
      files: [],
      projectId: 'shop',
    })
  })
  it('ignores the note buttons when notes are off', () => {
    assert.deepEqual(routeInteraction(off, press()), { kind: 'ignore' })
    assert.deepEqual(routeInteraction(off, press({ actionId: 'note_dismiss' })), { kind: 'ignore' })
  })
})

describe('router: `note:` when notes are on', () => {
  it('routes a top-level `note:` from an approver to note carding, never to a session', () => {
    assert.deepEqual(routeMessage(on, message({ text: 'Note: fix the footer\nand the header' }), { botId: BOT }), {
      kind: 'note',
      note: 'fix the footer\nand the header',
      files: 0,
      threadTs: '100.1',
      projectId: 'shop',
    })
  })
  it('counts attached files so the reply can say they were not read', () => {
    const route = routeMessage(
      on,
      message({ subtype: 'file_share', files: [{ id: 'F1', name: 'a.txt', url_private: 'https://files.slack.com/a' }] }),
      { botId: BOT }
    )
    assert.equal(route.kind, 'note')
    assert.equal(route.files, 1)
  })
  it('answers nobody but the project approvers', () => {
    assert.deepEqual(routeMessage(on, message({ user: 'USTRANGER' }), { botId: BOT }), { kind: 'ignore' })
  })
  it('is a reply like any other inside a thread', () => {
    const route = routeMessage(on, message({ thread_ts: '90.0' }), { botId: BOT })
    assert.equal(route.kind, 'chat')
  })
  it('leaves sentences that merely start with "note" alone', () => {
    assert.equal(routeMessage(on, message({ text: 'note that the footer is broken' }), { botId: BOT }).kind, 'direct')
  })
  it('means nothing in a channel no project owns', () => {
    assert.deepEqual(routeMessage(on, message({ channel: 'C0NOBODY1', user: DESK }), { botId: BOT }), { kind: 'ignore' })
  })
})

describe('router: the note buttons', () => {
  it('routes Start and Dismiss for an approver in the project channel', () => {
    assert.deepEqual(routeInteraction(on, press()), {
      kind: 'note-start',
      identifier: 'NOTE-3',
      threadTs: '222.333',
      projectId: 'shop',
    })
    assert.deepEqual(routeInteraction(on, press({ actionId: 'note_dismiss' })), {
      kind: 'note-dismiss',
      identifier: 'NOTE-3',
      threadTs: '222.333',
      projectId: 'shop',
    })
  })
  it('refuses anyone who is not an approver of that project', () => {
    assert.equal(routeInteraction(on, press({ user: 'USTRANGER' })).kind, 'denied')
  })
  it('ignores a value that is not a desk-made note identifier', () => {
    for (const value of ['WS-12', 'NOTE-', 'NOTE-1 extra', '', 'note-1']) {
      assert.deepEqual(routeInteraction(on, press({ value })), { kind: 'ignore' }, value)
    }
  })
})

describe('store: note records', () => {
  it('numbers notes, keeps each one, and hands back copies', () => {
    const store = openStore(fs.mkdtempSync(path.join(os.tmpdir(), 'ticket-desk-notes-store-')))
    assert.equal(store.nextNoteIdentifier(), 'NOTE-1')
    assert.equal(store.nextNoteIdentifier(), 'NOTE-2')
    store.putNote('NOTE-1', { projectId: 'shop', title: 't' })
    const got = store.getNote('NOTE-1')
    assert.deepEqual(got, { projectId: 'shop', title: 't' })
    got.projectId = 'changed'
    assert.equal(store.getNote('NOTE-1').projectId, 'shop')
    assert.equal(store.getNote('NOTE-9'), null)
    assert.equal(store.getNote('__proto__'), null)
  })
  it('survives a restart and keeps a bounded number of notes', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ticket-desk-notes-store-'))
    const store = openStore(dir)
    for (let n = 1; n <= 260; n += 1) store.putNote(`NOTE-${n}`, { projectId: 'shop', n })
    const again = openStore(dir)
    assert.equal(again.getNote('NOTE-260').n, 260)
    assert.equal(again.getNote('NOTE-1'), null)
  })
  it('does not count note records as open sessions', () => {
    const store = openStore(fs.mkdtempSync(path.join(os.tmpdir(), 'ticket-desk-notes-store-')))
    store.putNote('NOTE-1', { projectId: 'shop' })
    assert.deepEqual(store.openIdentifiers(), [])
  })
})
