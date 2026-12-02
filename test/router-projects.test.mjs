import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadConfig } from '../lib/config.mjs'
import { routeInteraction, routeMessage } from '../lib/router.mjs'

const SHA = 'a'.repeat(40)
const BOT = 'B0DESK'
const DESK = 'UDESKAAA' // the global approver from SLACK_ALLOWED_USER_IDS
const LEON = 'ULEONAAA' // approver of windowshop only
const KIRA = 'UKIRAAAA' // approver of dawn-maps only

const PROJECTS = [
  {
    id: 'windowshop',
    name: 'WindowShop',
    channelId: 'C0WCWCWC',
    repoDir: '/abs/windowshop',
    mode: 'worktree',
    worktreeRoot: '/abs/trees',
    intake: { kind: 'webhook', teamKeys: ['WS'] },
    approvers: [LEON],
    release: true,
  },
  {
    id: 'dawn-maps',
    name: 'Dawn Maps',
    channelId: 'C0DTDTDT',
    repoDir: '/abs/dawn-maps',
    mode: 'in-place',
    intake: { kind: 'poll', teamKey: 'DT', linearProject: 'Dawn Maps' },
    approvers: [KIRA],
  },
  {
    // No approvers of its own: the desk's global approvers stand in.
    id: 'shared',
    name: 'Shared',
    channelId: 'C0SHARED1',
    repoDir: '/abs/shared',
    mode: 'worktree',
    worktreeRoot: '/abs/trees',
  },
  { id: 'spare', name: 'Spare', channelId: null, repoDir: '/abs/spare', mode: 'in-place' },
]

const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ticket-desk-router-')), 'projects.json')
fs.writeFileSync(file, `${JSON.stringify({ projects: PROJECTS }, null, 2)}\n`)
const config = loadConfig({
  SLACK_APP_TOKEN: 'xapp-1-test',
  SLACK_BOT_TOKEN: 'xoxb-test',
  SLACK_ALLOWED_USER_IDS: DESK,
  TICKET_PROJECTS_FILE: file,
})

const press = ({ user, channel, actionId = 'ticket_start', value = 'WS-12' }) => ({
  type: 'block_actions',
  user: { id: user },
  channel: { id: channel },
  message: { ts: '222.333' },
  actions: [{ action_id: actionId, value }],
})

const message = (overrides = {}) => ({
  type: 'message',
  channel: 'C0WCWCWC',
  user: LEON,
  ts: '100.1',
  text: 'fix the footer',
  ...overrides,
})

describe('router: every answer says which project it is about', () => {
  it('names the project on a start, a dismiss and a refusal', () => {
    assert.deepEqual(routeInteraction(config, press({ user: LEON, channel: 'C0WCWCWC' })), {
      kind: 'start',
      identifier: 'WS-12',
      threadTs: '222.333',
      instruction: '',
      projectId: 'windowshop',
    })
    assert.deepEqual(
      routeInteraction(config, press({ user: KIRA, channel: 'C0DTDTDT', actionId: 'ticket_dismiss', value: 'DT-3' })),
      { kind: 'dismiss', identifier: 'DT-3', threadTs: '222.333', projectId: 'dawn-maps' }
    )
    assert.deepEqual(routeInteraction(config, press({ user: 'UMUMMUMM', channel: 'C0WCWCWC' })), {
      kind: 'denied',
      userId: 'UMUMMUMM',
      channelId: 'C0WCWCWC',
      projectId: 'windowshop',
    })
  })

  it('names the project on a message, a thread command and a desk status', () => {
    assert.deepEqual(routeMessage(config, message(), { botId: BOT }), {
      kind: 'direct',
      threadTs: '100.1',
      text: 'fix the footer',
      files: [],
      projectId: 'windowshop',
    })
    assert.deepEqual(
      routeMessage(config, message({ text: 'close', thread_ts: '90.0', ts: '100.2' }), { botId: BOT }),
      { kind: 'close', threadTs: '90.0', projectId: 'windowshop' }
    )
    assert.deepEqual(
      routeMessage(config, message({ text: 'carry on', thread_ts: '90.0', ts: '100.2' }), { botId: BOT }),
      { kind: 'chat', threadTs: '90.0', text: 'carry on', files: [], projectId: 'windowshop' }
    )
    assert.deepEqual(routeMessage(config, message({ text: 'status' }), { botId: BOT }), {
      kind: 'desk-status',
      threadTs: '100.1',
      projectId: 'windowshop',
    })
  })

  it('reads this app’s own top-level post as a card, in a linked channel only', () => {
    assert.deepEqual(
      routeMessage(config, message({ bot_id: BOT, user: 'UBOT', channel: 'C0DTDTDT' }), { botId: BOT }),
      { kind: 'card', threadTs: '100.1', projectId: 'dawn-maps' }
    )
    assert.deepEqual(
      routeMessage(config, message({ bot_id: BOT, user: 'UBOT', channel: 'C0NOBODY' }), { botId: BOT }),
      { kind: 'ignore' }
    )
    assert.deepEqual(
      routeMessage(config, message({ bot_id: BOT, user: 'UBOT', thread_ts: '90.0' }), { botId: BOT }),
      { kind: 'ignore' }
    )
  })
})

describe('router: only an approver of this project, only in this project’s channel', () => {
  it('refuses an approver of another project, by button and by message', () => {
    assert.equal(routeInteraction(config, press({ user: LEON, channel: 'C0DTDTDT' })).kind, 'denied')
    assert.equal(routeInteraction(config, press({ user: KIRA, channel: 'C0WCWCWC' })).kind, 'denied')
    assert.deepEqual(routeMessage(config, message({ user: KIRA }), { botId: BOT }), { kind: 'ignore' })
    assert.deepEqual(
      routeMessage(config, message({ user: LEON, channel: 'C0DTDTDT' }), { botId: BOT }),
      { kind: 'ignore' }
    )
  })

  it('lets an approver of two projects act in both', () => {
    const both = loadConfig({
      SLACK_APP_TOKEN: 'xapp-1-test',
      SLACK_BOT_TOKEN: 'xoxb-test',
      SLACK_ALLOWED_USER_IDS: DESK,
      TICKET_PROJECTS_FILE: (() => {
        const other = path.join(
          fs.mkdtempSync(path.join(os.tmpdir(), 'ticket-desk-router-')),
          'projects.json'
        )
        const projects = PROJECTS.map((project) =>
          project.id === 'dawn-maps' ? { ...project, approvers: [KIRA, LEON] } : project
        )
        fs.writeFileSync(other, `${JSON.stringify({ projects }, null, 2)}\n`)
        return other
      })(),
    })
    assert.equal(routeInteraction(both, press({ user: LEON, channel: 'C0DTDTDT' })).kind, 'start')
    assert.equal(routeInteraction(both, press({ user: LEON, channel: 'C0WCWCWC' })).kind, 'start')
  })

  it('falls back to the desk’s global approvers only where a project names none', () => {
    assert.equal(routeInteraction(config, press({ user: DESK, channel: 'C0SHARED1' })).kind, 'start')
    assert.equal(routeMessage(config, message({ user: DESK, channel: 'C0SHARED1' }), { botId: BOT }).kind, 'direct')
    assert.equal(routeInteraction(config, press({ user: DESK, channel: 'C0WCWCWC' })).kind, 'denied')
    assert.deepEqual(routeMessage(config, message({ user: DESK }), { botId: BOT }), { kind: 'ignore' })
  })

  it('gives an unlinked project nothing at all', () => {
    for (const channel of ['C0SPARE11', 'C0NOBODY', '']) {
      assert.deepEqual(routeMessage(config, message({ channel, user: DESK }), { botId: BOT }), {
        kind: 'ignore',
      })
      assert.deepEqual(routeInteraction(config, press({ user: DESK, channel })), { kind: 'ignore' })
    }
    assert.equal(config.projects.byId('spare').channelId, null)
  })
})

describe('router: the deploy buttons belong to projects that release', () => {
  it('promotes only in a release project, and refuses a stranger either way', () => {
    assert.deepEqual(
      routeInteraction(config, press({ user: LEON, channel: 'C0WCWCWC', actionId: 'deploy_promote', value: SHA })),
      { kind: 'promote', sha: SHA, rollback: false, threadTs: '222.333', projectId: 'windowshop' }
    )
    assert.equal(
      routeInteraction(config, press({ user: LEON, channel: 'C0WCWCWC', actionId: 'deploy_rollback', value: SHA }))
        .rollback,
      true
    )
    assert.deepEqual(
      routeInteraction(config, press({ user: KIRA, channel: 'C0DTDTDT', actionId: 'deploy_promote', value: SHA })),
      { kind: 'ignore' },
      'dawn-maps has release: false'
    )
    assert.equal(
      routeInteraction(config, press({ user: 'UMUMMUMM', channel: 'C0DTDTDT', actionId: 'deploy_promote', value: SHA }))
        .kind,
      'denied'
    )
  })
})

describe('router: linking a channel to a project', () => {
  const link = (overrides = {}) =>
    routeMessage(config, message({ channel: 'C0NOBODY', user: DESK, text: 'link dawn-maps', ...overrides }), {
      botId: BOT,
    })

  it('reads a link request from a global approver in a channel no project owns', () => {
    assert.deepEqual(link(), {
      kind: 'link',
      projectId: 'dawn-maps',
      channelId: 'C0NOBODY',
      threadTs: '100.1',
    })
    assert.deepEqual(link({ text: '  link dawn-maps  ' }), {
      kind: 'link',
      projectId: 'dawn-maps',
      channelId: 'C0NOBODY',
      threadTs: '100.1',
    })
    assert.equal(link({ thread_ts: '90.0', ts: '100.2' }).threadTs, '90.0')
  })

  it('ignores a link request from anyone but a global approver', () => {
    assert.deepEqual(link({ user: LEON }), { kind: 'ignore' }, 'a project approver is not a desk approver')
    assert.deepEqual(link({ user: 'UMUMMUMM' }), { kind: 'ignore' })
    assert.deepEqual(link({ user: undefined, bot_id: BOT }), { kind: 'ignore' })
  })

  it('ignores anything else said in a channel no project owns', () => {
    // `link <project-id>` as written: a project id is lowercase, so nothing else is a link.
    for (const text of ['fix the footer', 'link', 'LINK dawn-maps', 'link Dawn-Maps', 'link dawn maps', 'status']) {
      assert.deepEqual(link({ text }), { kind: 'ignore' }, text)
    }
    assert.deepEqual(
      link({ subtype: 'file_share', text: 'link dawn-maps', files: [{ id: 'F1', name: 'a.pdf', url_private: 'https://files.slack.com/f' }] }),
      { kind: 'ignore' },
      'a link request carries no files'
    )
  })

  it('answers the same words in an owned channel instead of starting a session', () => {
    // docs/design.md, lib/router.mjs: the whole point of `link` is that it is typed in
    // whichever channel you are in, so aiming it at the wrong one is ordinary. It used to
    // become a Claude session whose instruction was the words "link spare".
    assert.deepEqual(routeMessage(config, message({ text: 'link spare' }), { botId: BOT }), {
      kind: 'link-taken',
      wanted: 'spare',
      threadTs: '100.1',
      projectId: 'windowshop',
    })
    assert.deepEqual(routeMessage(config, message({ text: 'link windowshop' }), { botId: BOT }), {
      kind: 'link-taken',
      wanted: 'windowshop',
      threadTs: '100.1',
      projectId: 'windowshop',
    })
    // Still an ordinary request when it is not that command, and still a reply in a thread.
    assert.equal(routeMessage(config, message({ text: 'link the two importers' }), { botId: BOT }).kind, 'direct')
    assert.equal(
      routeMessage(config, message({ text: 'link spare', thread_ts: '90.0', ts: '100.2' }), { botId: BOT }).kind,
      'chat'
    )
  })
})
