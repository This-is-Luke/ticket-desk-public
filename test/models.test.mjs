import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildClaudeArgs } from '../lib/claude-runner.mjs'
import { loadConfig } from '../lib/config.mjs'
import { DEFAULT_MODELS, chosenModel, modelLabel, parseModelCommand, withModelPicker } from '../lib/models.mjs'
import { loadProjects, validateDesk } from '../lib/projects.mjs'
import { routeInteraction, routeMessage } from '../lib/router.mjs'

const PROFILES = ['generic', 'node-web', 'unreal']
const SESSION = '0b6f4c1e-8f0a-4d3e-9c57-2a1d5e7b9f10'
const card = () => [
  { type: 'section', text: { type: 'mrkdwn', text: '*WS-7 · Fix it*' } },
  { type: 'actions', elements: [
    { type: 'button', action_id: 'ticket_start', value: 'WS-7', text: { type: 'plain_text', text: 'Start work' } },
    { type: 'button', action_id: 'ticket_dismiss', value: 'WS-7', text: { type: 'plain_text', text: 'Dismiss' } },
  ] },
]
const pressWith = (selected) => ({
  state: { values: { any_block: { ticket_model: { type: 'static_select', selected_option: selected ? { value: selected } : null } } } },
})

describe('the models a desk offers', () => {
  it('offers the current Claude models and "your default" unless told otherwise', () => {
    assert.deepEqual(DEFAULT_MODELS.map((m) => m.key), ['default', 'fable', 'opus', 'sonnet', 'haiku'])
    assert.equal(DEFAULT_MODELS[0].id, '')
    assert.equal(DEFAULT_MODELS.find((m) => m.key === 'opus').id, 'claude-opus-5-5')
    assert.deepEqual(validateDesk({}, { projects: [], profileNames: PROFILES }).models, DEFAULT_MODELS)
  })

  it('lets the owner set the list, and is strict about it', () => {
    const models = [{ key: 'cheap', label: 'Cheap', id: 'claude-haiku-5-5' }, { key: 'best', label: 'Best', id: 'claude-fable-5-2' }]
    assert.deepEqual(validateDesk({ models }, { projects: [], profileNames: PROFILES }).models, models)
    for (const bad of [
      [],
      [{ key: 'A B', label: 'x', id: 'm' }],
      [{ key: 'a', label: '', id: 'm' }],
      [{ key: 'a', label: 'x', id: '--dangerously-skip-permissions' }],
      [{ key: 'a', label: 'x', id: 'has space' }],
      [{ key: 'a', label: 'x', id: 'm' }, { key: 'a', label: 'y', id: 'n' }],
      [{ key: 'a', label: 'x', id: 'm', extra: 1 }],
      [{ key: 'a', label: '<!channel>', id: 'm' }],
    ]) {
      assert.throws(() => validateDesk({ models: bad }, { projects: [], profileNames: PROFILES }), /models/, JSON.stringify(bad))
    }
  })

  it('reaches the config whether or not projects.json has a desk block', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'desk-models-')), 'projects.json')
    fs.writeFileSync(file, JSON.stringify({ projects: [{ id: 'a', name: 'A', channelId: 'C0AAAAAAA1', repoDir: '/r', mode: 'in-place', intake: { kind: 'none' } }] }))
    const config = loadConfig({ SLACK_APP_TOKEN: 'xapp-1-test', SLACK_BOT_TOKEN: 'xoxb-test', SLACK_ALLOWED_USER_IDS: 'ULEON00', TICKET_PROJECTS_FILE: file })
    assert.deepEqual(config.projects.models, DEFAULT_MODELS)
    assert.deepEqual(loadProjects({ file: '/nowhere.json', legacyEnv: { SLACK_CHANNEL_ID: 'C0AAAAAAA1', TICKET_REPO_DIR: '/r', TICKET_WORKTREE_ROOT: '/w' }, profileNames: PROFILES }).models, DEFAULT_MODELS)
  })
})

describe('the picker on a ticket card', () => {
  it('sits beside Start work, lists every model, and starts on the default', () => {
    const blocks = withModelPicker(card(), DEFAULT_MODELS)
    const actions = blocks.find((b) => b.type === 'actions')
    assert.deepEqual(actions.elements.map((e) => e.action_id), ['ticket_start', 'ticket_model', 'ticket_dismiss'])
    const select = actions.elements[1]
    assert.equal(select.type, 'static_select')
    assert.deepEqual(select.options.map((o) => o.value), ['default', 'fable', 'opus', 'sonnet', 'haiku'])
    assert.equal(select.initial_option.value, 'default')
  })

  it('is added once however often it is asked for, and only to a card that can be started', () => {
    const once = withModelPicker(card(), DEFAULT_MODELS)
    assert.deepEqual(withModelPicker(once, DEFAULT_MODELS), once)
    const settled = [{ type: 'section', text: { type: 'mrkdwn', text: 'x' } }]
    assert.deepEqual(withModelPicker(settled, DEFAULT_MODELS), settled)
    const release = [{ type: 'actions', elements: [{ type: 'button', action_id: 'deploy_promote', value: 'x' }] }]
    assert.deepEqual(withModelPicker(release, DEFAULT_MODELS), release)
    assert.deepEqual(withModelPicker(card(), [DEFAULT_MODELS[0]]), card(), 'one choice is no choice: no menu')
  })
})

describe('which model a press of Start means', () => {
  it('is the one selected on the card', () => {
    assert.deepEqual(chosenModel(pressWith('opus'), DEFAULT_MODELS), DEFAULT_MODELS.find((m) => m.key === 'opus'))
  })

  it('is the default when nothing was selected, the card has no menu, or the value is not one on offer', () => {
    for (const payload of [pressWith(null), {}, { state: {} }, pressWith('gpt'), pressWith('--model x'), pressWith('__proto__')]) {
      assert.equal(chosenModel(payload, DEFAULT_MODELS).key, 'default')
    }
  })

  it('only ever hands Claude a model id from the configured list', () => {
    const opus = chosenModel(pressWith('opus'), DEFAULT_MODELS)
    const args = buildClaudeArgs({ sessionId: SESSION, resume: false, model: opus.id })
    assert.equal(args[args.indexOf('--model') + 1], 'claude-opus-5-5')
    assert.equal(buildClaudeArgs({ sessionId: SESSION, resume: false, model: chosenModel({}, DEFAULT_MODELS).id }).includes('--model'), false)
  })
})

describe('changing model in a thread', () => {
  it('understands `model opus`, by key or by label, and `model` alone as a question', () => {
    assert.equal(parseModelCommand('model opus', DEFAULT_MODELS).model.key, 'opus')
    assert.equal(parseModelCommand(' Model  Haiku ', DEFAULT_MODELS).model.key, 'haiku')
    assert.equal(parseModelCommand('model Opus 5.5', DEFAULT_MODELS).model.key, 'opus')
    assert.deepEqual(parseModelCommand('model', DEFAULT_MODELS), { ask: true })
    assert.deepEqual(parseModelCommand('model gpt', DEFAULT_MODELS), { unknown: 'gpt' })
  })

  it('leaves ordinary sentences alone', () => {
    for (const text of ['model the terrain after Table Mountain', 'modelling', 'the model is wrong', 'model opus please use the big one']) {
      assert.equal(parseModelCommand(text, DEFAULT_MODELS), null, text)
    }
  })

  it('names a model for people', () => {
    assert.equal(modelLabel('claude-opus-5-5', DEFAULT_MODELS), 'Opus 5.5')
    assert.equal(modelLabel('', DEFAULT_MODELS), 'your default model')
    assert.equal(modelLabel('something-else', DEFAULT_MODELS), 'something-else')
  })
})

describe('routing', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'desk-models-r-')), 'projects.json')
  fs.writeFileSync(file, JSON.stringify({ projects: [{ id: 'a', name: 'A', channelId: 'C0AAAAAAA1', repoDir: '/r', mode: 'in-place', intake: { kind: 'none' } }] }))
  const config = loadConfig({ SLACK_APP_TOKEN: 'xapp-1-test', SLACK_BOT_TOKEN: 'xoxb-test', SLACK_ALLOWED_USER_IDS: 'ULEON00', TICKET_PROJECTS_FILE: file })
  const reply = (text, overrides = {}) => routeMessage(config, { type: 'message', channel: 'C0AAAAAAA1', user: 'ULEON00', ts: '100.2', thread_ts: '90.0', text, ...overrides }, { botId: 'B0' })

  it('treats `model …` in a thread as a command only when it names a model or asks', () => {
    assert.deepEqual(reply('model sonnet'), { kind: 'model', modelKey: 'sonnet', threadTs: '90.0', projectId: 'a' })
    assert.deepEqual(reply('model'), { kind: 'model', modelKey: '', threadTs: '90.0', projectId: 'a' })
    assert.deepEqual(reply('model gpt'), { kind: 'model', modelKey: null, unknown: 'gpt', threadTs: '90.0', projectId: 'a' })
    assert.equal(reply('model the terrain after Table Mountain').kind, 'chat')
    assert.deepEqual(reply('model opus', { user: 'UMUM000' }), { kind: 'ignore' })
  })

  it('does nothing when the menu itself is changed: only Start acts', () => {
    const changed = routeInteraction(config, { type: 'block_actions', user: { id: 'ULEON00' }, channel: { id: 'C0AAAAAAA1' }, message: { ts: '200.1' }, actions: [{ action_id: 'ticket_model', selected_option: { value: 'opus' } }] })
    assert.deepEqual(changed, { kind: 'ignore' })
  })
})
