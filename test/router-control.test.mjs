import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadConfig } from '../lib/config.mjs'
import { routeInteraction, routeMessage } from '../lib/router.mjs'

const BOT = 'B0DESK'
const TOKEN = 'a1'.repeat(16)

function configWith(desk) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'router-control-')), 'projects.json')
  fs.writeFileSync(
    file,
    JSON.stringify({
      ...(desk ? { desk } : {}),
      projects: [
        { id: 'windowshop', name: 'WindowShop', channelId: 'C0WINDOWSH', repoDir: '/repos/ws', mode: 'worktree', worktreeRoot: '/trees/ws', intake: { kind: 'webhook', teamKeys: ['WS'] }, profile: 'node-web' },
        { id: 'kira-site', name: 'Kira site', channelId: 'C0KIRASITE', repoDir: '/repos/kira', mode: 'worktree', worktreeRoot: '/trees/kira', intake: { kind: 'none' }, approvers: ['UKIRA00'] },
      ],
    })
  )
  return loadConfig({
    SLACK_APP_TOKEN: 'xapp-1-test',
    SLACK_BOT_TOKEN: 'xoxb-test',
    SLACK_ALLOWED_USER_IDS: 'ULEON00',
    TICKET_PROJECTS_FILE: file,
  })
}
const config = configWith({ controlChannelId: 'C0CONTROL1', newProjectRoot: '/repos', worktreeBase: '/trees' })
const message = (overrides = {}) => ({ type: 'message', channel: 'C0WINDOWSH', user: 'ULEON00', ts: '100.1', text: 'hello', ...overrides })
const route = (overrides) => routeMessage(config, message(overrides), { botId: BOT })
const press = (overrides = {}, target = config) =>
  routeInteraction(target, {
    type: 'block_actions',
    user: { id: 'ULEON00' },
    channel: { id: 'C0WINDOWSH' },
    message: { ts: '200.1' },
    actions: [{ action_id: 'git_confirm', value: '{"kind":"push"}' }],
    ...overrides,
  })

describe('fixed commands in a project channel (design-control invariant 9)', () => {
  it('answers the read-only git commands without starting a session', () => {
    for (const [text, verb] of [['git status', 'status'], ['Git Log', 'log'], ['git diff', 'diff'], ['branches', 'branches']]) {
      assert.deepEqual(route({ text }), { kind: 'git-read', verb, threadTs: '100.1', projectId: 'windowshop' })
    }
  })

  it('asks before pulling or pushing', () => {
    assert.deepEqual(route({ text: 'pull' }), { kind: 'git-ask', verb: 'pull', threadTs: '100.1', inThread: false, projectId: 'windowshop' })
    assert.deepEqual(route({ text: 'push' }), { kind: 'git-ask', verb: 'push', threadTs: '100.1', inThread: false, projectId: 'windowshop' })
  })

  it('treats anything more than the bare command as an ordinary request', () => {
    for (const text of ['git status of the footer work', 'push --force', 'git push origin main', 'pull the hero image up a bit', 'git status; rm -rf ~']) {
      assert.equal(route({ text }).kind, 'direct', text)
    }
  })

  it('in a thread, push means that session’s branch; the other commands are conversation', () => {
    assert.deepEqual(route({ text: 'push', thread_ts: '90.0', ts: '100.2' }), { kind: 'git-ask', verb: 'push', threadTs: '90.0', inThread: true, projectId: 'windowshop' })
    assert.equal(route({ text: 'git status', thread_ts: '90.0', ts: '100.2' }).kind, 'chat')
    assert.equal(route({ text: 'pull', thread_ts: '90.0', ts: '100.2' }).kind, 'chat')
  })

  it('brings up a ticket card on request, and plans from requirements', () => {
    assert.deepEqual(route({ text: 'card ws-12' }), { kind: 'card-request', identifier: 'WS-12', threadTs: '100.1', projectId: 'windowshop' })
    assert.equal(route({ text: 'card WS-12 please' }).kind, 'direct')
    assert.deepEqual(route({ text: 'plan: a booking page' }), { kind: 'plan', request: 'a booking page', files: [], threadTs: '100.1', projectId: 'windowshop' })
    assert.equal(route({ text: 'planning the launch' }).kind, 'direct')
  })

  it('gives none of it to someone who is not that project’s approver', () => {
    for (const text of ['git status', 'pull', 'push', 'card WS-1', 'plan: x']) {
      assert.deepEqual(route({ text, user: 'UMUM000' }), { kind: 'ignore' })
      assert.deepEqual(route({ text, channel: 'C0KIRASITE' }), { kind: 'ignore' }, `${text} in a project Leon does not approve`)
    }
    assert.equal(route({ text: 'git status', channel: 'C0KIRASITE', user: 'UKIRA00' }).kind, 'git-read')
  })
})

describe('the control channel answers only the desk’s own approvers (invariant 14)', () => {
  const control = (overrides) => route({ channel: 'C0CONTROL1', ...overrides })

  it('knows projects, help and new project', () => {
    assert.deepEqual(control({ text: 'projects' }), { kind: 'desk-projects', channelId: 'C0CONTROL1', threadTs: '100.1' })
    assert.deepEqual(control({ text: 'Help' }), { kind: 'desk-help', channelId: 'C0CONTROL1', threadTs: '100.1' })
    assert.deepEqual(control({ text: 'new project Garden Planner' }), { kind: 'new-project', text: 'new project Garden Planner', files: [], channelId: 'C0CONTROL1', threadTs: '100.1' })
  })

  it('never starts a session there, whatever is typed', () => {
    for (const text of ['fix the footer', 'git status', 'push', 'plan: x', 'link windowshop']) {
      assert.equal(control({ text }).kind, 'desk-unknown', text)
    }
  })

  it('is silent to a project-only approver and to everyone else', () => {
    for (const user of ['UKIRA00', 'UMUM000', undefined]) {
      assert.deepEqual(control({ text: 'new project x', user }), { kind: 'ignore' })
      assert.deepEqual(control({ text: 'projects', user }), { kind: 'ignore' })
    }
  })

  it('ignores replies in its threads and its own bot’s posts', () => {
    assert.deepEqual(control({ text: 'projects', thread_ts: '90.0', ts: '100.2' }), { kind: 'ignore' })
    assert.deepEqual(control({ bot_id: BOT, user: 'UBOT000', text: 'New project' }), { kind: 'ignore' })
  })

  it('does not exist when the desk block is absent', () => {
    const bare = configWith(null)
    assert.deepEqual(routeMessage(bare, message({ channel: 'C0CONTROL1', text: 'projects' }), { botId: BOT }), { kind: 'ignore' })
  })
})

describe('linking the control channel', () => {
  it('is `link desk` from a desk approver in a channel nothing owns', () => {
    assert.deepEqual(route({ channel: 'C0UNOWNED1', text: 'link desk' }), { kind: 'link-desk', channelId: 'C0UNOWNED1', threadTs: '100.1' })
    assert.deepEqual(route({ channel: 'C0UNOWNED1', text: 'link desk', user: 'UKIRA00' }), { kind: 'ignore' })
    assert.equal(route({ channel: 'C0UNOWNED1', text: 'link windowshop' }).kind, 'link')
  })
})

describe('confirm buttons', () => {
  it('route a project button for that project’s approver, with the value untouched', () => {
    assert.deepEqual(press(), { kind: 'git-confirm', value: '{"kind":"push"}', messageTs: '200.1', threadTs: '200.1', projectId: 'windowshop' })
    assert.equal(press({ actions: [{ action_id: 'git_cancel', value: 'x' }] }).kind, 'git-cancel')
    assert.equal(press({ actions: [{ action_id: 'plan_approve', value: TOKEN }] }).kind, 'plan-approve')
    assert.equal(press({ message: { ts: '200.2', thread_ts: '200.1' } }).threadTs, '200.1')
  })

  it('refuse a project button from anyone else', () => {
    assert.equal(press({ user: { id: 'UMUM000' } }).kind, 'denied')
    assert.equal(press({ channel: { id: 'C0KIRASITE' } }).kind, 'denied')
    assert.deepEqual(press({ channel: { id: 'C0UNOWNED1' } }), { kind: 'ignore' })
    assert.deepEqual(press({ actions: [{ action_id: 'git_confirm', value: '' }] }), { kind: 'ignore' })
    assert.deepEqual(press({ actions: [{ action_id: 'git_confirm', value: 'x'.repeat(2001) }] }), { kind: 'ignore' })
  })

  it('route the new-project buttons only in the control channel, only for a desk approver, only with a real token', () => {
    const desk = (overrides = {}) => press({ channel: { id: 'C0CONTROL1' }, actions: [{ action_id: 'new_project_confirm', value: TOKEN }], ...overrides })
    assert.deepEqual(desk(), { kind: 'new-project-confirm', token: TOKEN, channelId: 'C0CONTROL1', messageTs: '200.1', threadTs: '200.1' })
    assert.equal(desk({ actions: [{ action_id: 'new_project_cancel', value: TOKEN }] }).kind, 'new-project-cancel')
    assert.equal(desk({ user: { id: 'UKIRA00' } }).kind, 'denied-desk')
    assert.deepEqual(desk({ channel: { id: 'C0WINDOWSH' } }), { kind: 'ignore' })
    assert.deepEqual(desk({ actions: [{ action_id: 'new_project_confirm', value: 'not-a-token' }] }), { kind: 'ignore' })
    assert.deepEqual(press({ channel: { id: 'C0CONTROL1' }, actions: [{ action_id: 'git_confirm', value: 'x' }] }), { kind: 'ignore' })
  })
})
