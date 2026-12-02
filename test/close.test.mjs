import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadConfig } from '../lib/config.mjs'
import { routeMessage } from '../lib/router.mjs'
import { sessionProcesses } from '../lib/terminals.mjs'
import { ensureWorktree, removeWorktree } from '../lib/worktree.mjs'

const ENV = {
  SLACK_APP_TOKEN: 'xapp-1-test',
  SLACK_BOT_TOKEN: 'xoxb-test',
  SLACK_CHANNEL_ID: 'C0TICKETS',
  SLACK_ALLOWED_USER_IDS: 'ULEON',
  TICKET_REPO_DIR: '/repo',
  TICKET_WORKTREE_ROOT: '/trees',
  // Configuration: the legacy variables describe the one project only when no projects file
  // exists, so these tests name a path that is not there.
  TICKET_PROJECTS_FILE: path.join(import.meta.dirname, 'no-such-projects.json'),
}
const SESSION = '0b6f4c1e-8f0a-4d3e-9c57-2a1d5e7b9f10'
const LOG = '/state/logs/WS-7.log'

describe('close: a thread command, and only Leon’s', () => {
  const config = loadConfig(ENV)
  const reply = (overrides = {}) =>
    routeMessage(config, {
      type: 'message',
      channel: 'C0TICKETS',
      user: 'ULEON',
      ts: '100.2',
      thread_ts: '90.0',
      text: 'close',
      ...overrides,
    })

  it('recognises close and reopen in a thread, whatever the case', () => {
    // lib/router.mjs: every non-ignore result now names its project.
    assert.deepEqual(reply(), { kind: 'close', threadTs: '90.0', projectId: 'default' })
    assert.deepEqual(reply({ text: ' Close ' }), { kind: 'close', threadTs: '90.0', projectId: 'default' })
    assert.deepEqual(reply({ text: 'reopen' }), { kind: 'reopen', threadTs: '90.0', projectId: 'default' })
  })

  it('treats the word inside a sentence as ordinary conversation', () => {
    assert.equal(reply({ text: 'close the gap under the header' }).kind, 'chat')
  })

  it('ignores it from anyone else, and does not close anything from the channel itself', () => {
    assert.deepEqual(reply({ user: 'UMUM' }), { kind: 'ignore' })
    assert.equal(reply({ thread_ts: undefined, ts: '100.2' }).kind, 'direct')
  })
})

describe('close: only this session’s own windows are shut', () => {
  const processes = [
    { pid: 10, args: ['tail', '-n', '+1', '-f', LOG] },
    { pid: 11, args: ['tail', '-n', '+1', '-f', '/state/logs/WS-8.log'] },
    { pid: 12, args: ['/home/leon/.local/bin/claude', '--resume', SESSION] },
    { pid: 13, args: ['claude', '--resume', '11111111-2222-4333-8444-555555555555'] },
    { pid: 14, args: ['claude', '-p', '--output-format', 'stream-json', '--resume', SESSION] },
    { pid: 15, args: ['claude'] },
    { pid: 16, args: ['bash', '-c', `echo tail -n +1 -f ${LOG} --resume ${SESSION}`] },
    { pid: 17, args: ['tail', '-f', LOG] },
  ]

  it('picks the log follower and the hand-driven session, nothing else', () => {
    assert.deepEqual(sessionProcesses(processes, { logFile: LOG, sessionId: SESSION }), [10, 12])
  })

  it('never touches the headless turn, another session, or a bare claude', () => {
    const found = sessionProcesses(processes, { logFile: LOG, sessionId: SESSION })
    for (const pid of [11, 13, 14, 15, 16, 17]) assert.equal(found.includes(pid), false, String(pid))
  })

  it('finds nothing without a real session id and log file', () => {
    assert.deepEqual(sessionProcesses(processes, { logFile: '', sessionId: '' }), [])
    assert.deepEqual(sessionProcesses(processes, { logFile: LOG, sessionId: 'not-a-uuid' }), [10])
    assert.deepEqual(sessionProcesses([], { logFile: LOG, sessionId: SESSION }), [])
  })
})

describe('close: the worktree goes only when nothing would be lost', () => {
  function repo() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ticket-desk-close-'))
    const repoDir = path.join(root, 'repo')
    fs.mkdirSync(repoDir)
    const git = (...args) => execFileSync('git', ['-C', repoDir, ...args], { stdio: 'pipe' })
    git('init', '-q', '-b', 'main')
    git('config', 'user.email', 'test@example.com')
    git('config', 'user.name', 'Test')
    fs.writeFileSync(path.join(repoDir, 'a.txt'), 'a\n')
    git('add', '.')
    git('commit', '-q', '-m', 'first')
    return { config: { repoDir, worktreeRoot: path.join(root, 'trees'), baseBranch: 'main' }, git }
  }

  it('removes a clean worktree and keeps its branch', async () => {
    const { config, git } = repo()
    const plan = await ensureWorktree(config, 'WS-7')
    assert.deepEqual(await removeWorktree(config, 'WS-7'), { removed: true })
    assert.equal(fs.existsSync(plan.dir), false)
    assert.match(String(git('branch', '--list', 'ticket/ws-7')), /ticket\/ws-7/)
  })

  it('keeps a worktree with uncommitted work, and says why', async () => {
    const { config } = repo()
    const plan = await ensureWorktree(config, 'WS-8')
    fs.writeFileSync(path.join(plan.dir, 'draft.txt'), 'not committed\n')
    const result = await removeWorktree(config, 'WS-8')
    assert.equal(result.removed, false)
    assert.match(result.reason, /uncommitted/)
    assert.equal(fs.existsSync(path.join(plan.dir, 'draft.txt')), true)
  })

  it('is content when the worktree is already gone, and refuses an unsafe name', async () => {
    const { config } = repo()
    assert.deepEqual(await removeWorktree(config, 'WS-9'), { removed: true })
    await assert.rejects(removeWorktree(config, '../../etc'), /unsafe/)
  })
})
