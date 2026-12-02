import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildClaudeArgs } from '../lib/claude-runner.mjs'
import { loadConfig } from '../lib/config.mjs'
import { DEFAULT_MODELS, EFFORTS, chosenEffort, effortLabel, parseEffortCommand, withEffortPicker, withModelPicker } from '../lib/models.mjs'
import { routeInteraction, routeMessage } from '../lib/router.mjs'
import { HANDOVER_RULES, HANDOVER_SETTINGS } from '../lib/wrap.mjs'

const SESSION = '0b6f4c1e-8f0a-4d3e-9c57-2a1d5e7b9f10'
const card = () => [
  { type: 'actions', elements: [
    { type: 'button', action_id: 'ticket_start', value: 'WS-7', text: { type: 'plain_text', text: 'Start work' } },
    { type: 'button', action_id: 'ticket_dismiss', value: 'WS-7', text: { type: 'plain_text', text: 'Dismiss' } },
  ] },
]
const pressWith = (effort, model) => ({
  state: { values: { b: {
    ticket_effort: { type: 'static_select', selected_option: effort ? { value: effort } : null },
    ticket_model: { type: 'static_select', selected_option: model ? { value: model } : null },
  } } },
})

describe('effort levels are the ones Claude takes, plus "leave it alone"', () => {
  it('lists default, low, medium, high, xhigh and max', () => {
    assert.deepEqual(EFFORTS.map((e) => e.key), ['default', 'low', 'medium', 'high', 'xhigh', 'max'])
    assert.equal(EFFORTS[0].level, '')
    assert.equal(effortLabel('xhigh'), 'extra high effort')
    assert.equal(effortLabel(''), 'default effort')
    assert.equal(effortLabel('nonsense'), 'default effort')
  })
})

describe('the effort menu on a card', () => {
  it('sits after the model menu: Start, Model, Effort, Dismiss', () => {
    const blocks = withEffortPicker(withModelPicker(card(), DEFAULT_MODELS))
    assert.deepEqual(blocks[0].elements.map((e) => e.action_id), ['ticket_start', 'ticket_model', 'ticket_effort', 'ticket_dismiss'])
    const select = blocks[0].elements[2]
    assert.deepEqual(select.options.map((o) => o.value), ['default', 'low', 'medium', 'high', 'xhigh', 'max'])
    assert.equal(select.initial_option.value, 'default')
  })

  it('goes straight after Start when there is no model menu, is added once, and only to a startable card', () => {
    const alone = withEffortPicker(card())
    assert.deepEqual(alone[0].elements.map((e) => e.action_id), ['ticket_start', 'ticket_effort', 'ticket_dismiss'])
    assert.deepEqual(withEffortPicker(alone), alone)
    const settled = [{ type: 'section', text: { type: 'mrkdwn', text: 'x' } }]
    assert.deepEqual(withEffortPicker(settled), settled)
    // Adding the model menu to a card that already has the effort one keeps the order right.
    assert.deepEqual(withModelPicker(alone, DEFAULT_MODELS)[0].elements.map((e) => e.action_id), ['ticket_start', 'ticket_model', 'ticket_effort', 'ticket_dismiss'])
  })
})

describe('which effort a press of Start means', () => {
  it('is the one selected, and the default for anything else', () => {
    assert.equal(chosenEffort(pressWith('high', 'opus')).level, 'high')
    for (const payload of [pressWith(null), {}, pressWith('ultra'), pressWith('--dangerously-skip-permissions'), pressWith('__proto__')]) {
      assert.equal(chosenEffort(payload).level, '')
    }
  })

  it('reaches Claude as --effort, only for a known level, and never for a read-only turn', () => {
    const args = buildClaudeArgs({ sessionId: SESSION, resume: false, effort: 'high' })
    assert.equal(args[args.indexOf('--effort') + 1], 'high')
    assert.equal(buildClaudeArgs({ sessionId: SESSION, resume: false, effort: '' }).includes('--effort'), false)
    assert.equal(buildClaudeArgs({ sessionId: SESSION, resume: false }).includes('--effort'), false)
    assert.throws(() => buildClaudeArgs({ sessionId: SESSION, resume: false, effort: 'ultra' }), /effort/)
    assert.throws(() => buildClaudeArgs({ sessionId: SESSION, resume: false, effort: '--settings x' }), /effort/)
    const handover = buildClaudeArgs({ sessionId: SESSION, resume: true, effort: 'max', planning: { settings: HANDOVER_SETTINGS, rules: HANDOVER_RULES } })
    assert.equal(handover.includes('--effort'), false)
  })
})

describe('changing effort in a thread', () => {
  it('understands `effort high`, a few natural spellings, and `effort` alone as a question', () => {
    assert.equal(parseEffortCommand('effort high').effort.level, 'high')
    assert.equal(parseEffortCommand(' Effort  XHIGH ').effort.level, 'xhigh')
    assert.equal(parseEffortCommand('effort extra high').effort.level, 'xhigh')
    assert.equal(parseEffortCommand('effort default').effort.level, '')
    assert.deepEqual(parseEffortCommand('effort'), { ask: true })
    assert.deepEqual(parseEffortCommand('effort ultra'), { unknown: 'ultra' })
  })

  it('leaves ordinary sentences alone', () => {
    for (const text of ['effort is wasted on this', 'efforts', 'put more effort into the header', 'effort high please']) {
      assert.equal(parseEffortCommand(text), null, text)
    }
  })
})

describe('routing', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'desk-effort-')), 'projects.json')
  fs.writeFileSync(file, JSON.stringify({ projects: [{ id: 'a', name: 'A', channelId: 'C0AAAAAAA1', repoDir: '/r', mode: 'in-place', intake: { kind: 'none' } }] }))
  const config = loadConfig({ SLACK_APP_TOKEN: 'xapp-1-test', SLACK_BOT_TOKEN: 'xoxb-test', SLACK_ALLOWED_USER_IDS: 'ULEON00', TICKET_PROJECTS_FILE: file })
  const reply = (text, overrides = {}) => routeMessage(config, { type: 'message', channel: 'C0AAAAAAA1', user: 'ULEON00', ts: '100.2', thread_ts: '90.0', text, ...overrides }, { botId: 'B0' })

  it('treats `effort …` in a thread as a command only when it names a level or asks', () => {
    assert.deepEqual(reply('effort max'), { kind: 'effort', effortKey: 'max', threadTs: '90.0', projectId: 'a' })
    assert.deepEqual(reply('effort'), { kind: 'effort', effortKey: '', threadTs: '90.0', projectId: 'a' })
    assert.deepEqual(reply('effort ultra'), { kind: 'effort', effortKey: null, unknown: 'ultra', threadTs: '90.0', projectId: 'a' })
    assert.equal(reply('put more effort into the header').kind, 'chat')
    assert.deepEqual(reply('effort max', { user: 'UMUM000' }), { kind: 'ignore' })
  })

  it('does nothing when the effort menu itself is changed', () => {
    const changed = routeInteraction(config, { type: 'block_actions', user: { id: 'ULEON00' }, channel: { id: 'C0AAAAAAA1' }, message: { ts: '200.1' }, actions: [{ action_id: 'ticket_effort', selected_option: { value: 'max' } }] })
    assert.deepEqual(changed, { kind: 'ignore' })
  })
})
