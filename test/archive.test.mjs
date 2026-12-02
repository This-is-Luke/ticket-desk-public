import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadConfig } from '../lib/config.mjs'
import { archivePath, buildArchive, writeArchive } from '../lib/archive.mjs'

const ENV = {
  SLACK_APP_TOKEN: 'xapp-1-test',
  SLACK_BOT_TOKEN: 'xoxb-test',
  SLACK_CHANNEL_ID: 'C0TICKETS',
  SLACK_ALLOWED_USER_IDS: 'ULEON',
  TICKET_REPO_DIR: '/repo',
  TICKET_WORKTREE_ROOT: '/trees',
  // Configuration: the legacy variables describe the one project only when no projects file
  // exists, and only a legacy desk keeps the old state folder, so this test names a path that
  // is not there rather than depending on whether this computer has a real projects file.
  TICKET_PROJECTS_FILE: path.join(import.meta.dirname, 'no-such-projects.json'),
}
const session = {
  identifier: 'WS-7',
  sessionId: '0b6f4c1e-8f0a-4d3e-9c57-2a1d5e7b9f10',
  dir: '/trees/WS-7',
  branch: 'ticket/ws-7',
  started: true,
  direct: false,
}
const record = {
  session,
  card: { title: 'Fix the contact page', url: 'https://linear.app/x/issue/WS-7' },
  closedAt: '2026-11-28T10:15:00.000Z',
  commits: ['a1b2c3d fix(contact): correct the phone number'],
  diffStat: '1 file changed, 1 insertion(+), 1 deletion(-)',
  worktree: { removed: true },
  messages: [
    { ts: '1795850000.000100', bot_id: 'B0DESK', text: 'New ticket WS-7: Fix the contact page' },
    { ts: '1795850060.000200', user: 'ULEON', text: 'also check the footer &amp; header' },
    { ts: '1795850300.000300', bot_id: 'B0DESK', text: 'Changed the number in `contact.astro`.' },
    { ts: '1795850400.000400', user: 'UMUM', text: 'hello?' },
  ],
  approverIds: ['ULEON'],
}

describe('archive: every closed session leaves a record of what was done', () => {
  const text = buildArchive(record)

  it('says what it was, when it closed, and where the work lives', () => {
    assert.match(text, /^# WS-7 — Fix the contact page/m)
    assert.match(text, /Linear ticket/)
    assert.match(text, /https:\/\/linear\.app\/x\/issue\/WS-7/)
    assert.match(text, /2026-11-28T10:15:00\.000Z/)
    assert.match(text, /ticket\/ws-7/)
    assert.match(text, /0b6f4c1e-8f0a-4d3e-9c57-2a1d5e7b9f10/)
  })

  it('lists the commits and the size of the change', () => {
    assert.match(text, /a1b2c3d fix\(contact\): correct the phone number/)
    assert.match(text, /1 file changed/)
  })

  it('keeps the whole conversation, in order, naming who spoke', () => {
    const approver = text.indexOf('also check the footer & header')
    const desk = text.indexOf('Changed the number in `contact.astro`.')
    assert.ok(approver > 0 && desk > approver)
    assert.match(text, /\*\*Approver\*\*/)
    assert.doesNotMatch(text, /Leon/)
    assert.match(text, /\*\*Desk\*\*/)
    assert.match(text, /\*\*Someone else \(UMUM\)\*\*/)
  })

  it('is honest when nothing was committed or the worktree was kept', () => {
    const empty = buildArchive({
      ...record,
      commits: [],
      diffStat: '',
      worktree: { removed: false, reason: 'it has uncommitted changes' },
    })
    assert.match(empty, /No commits were made/)
    assert.match(empty, /kept.*uncommitted changes/)
  })

  it('describes a session an approver started from Slack, naming nobody', () => {
    const direct = buildArchive({
      ...record,
      card: null,
      session: { ...session, identifier: 'SLACK-3', branch: 'ticket/slack-3', direct: true },
      messages: [{ ts: '1795850060.000200', user: 'ULEON', text: 'make the footer blue' }],
    })
    assert.match(direct, /^# SLACK-3 — make the footer blue/m)
    assert.match(direct, /Started by an approver from Slack/)
    assert.doesNotMatch(direct, /Leon/)
  })
})

describe('archive: where records go', () => {
  it('defaults to a folder beside the daemon’s state, and can be moved', () => {
    assert.match(loadConfig(ENV).archiveDir, /windowshop-ticket-desk\/archive$/)
    assert.equal(loadConfig({ ...ENV, TICKET_ARCHIVE_DIR: '/records' }).archiveDir, '/records')
  })

  it('names a record by date and session, and never overwrites an earlier one', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ticket-desk-archive-'))
    const first = archivePath(dir, 'WS-7', '2026-11-28T10:15:00.000Z')
    assert.equal(first, path.join(dir, '2026-11-28-WS-7.md'))
    const log = path.join(dir, 'source.log')
    fs.writeFileSync(log, 'log line\n')
    const written = writeArchive({ dir, identifier: 'WS-7', closedAt: '2026-11-28T10:15:00.000Z', text: 'one', logFile: log })
    assert.equal(written.file, first)
    assert.equal(fs.readFileSync(written.log, 'utf8'), 'log line\n')
    const again = writeArchive({ dir, identifier: 'WS-7', closedAt: '2026-11-28T16:00:00.000Z', text: 'two', logFile: '/missing.log' })
    assert.equal(again.file, path.join(dir, '2026-11-28-WS-7-2.md'))
    assert.equal(again.log, null)
    assert.equal(fs.readFileSync(first, 'utf8'), 'one')
  })
})
