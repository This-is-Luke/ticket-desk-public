/**
 * Which Claude model a piece of work runs on, chosen by the approver in Slack.
 *
 * The list is the desk's own (the `models` setting, or the defaults below). Whatever Slack
 * sends back is only ever a key looked up in that list: the model id handed to Claude always
 * comes from configuration, never from a message or a button.
 */

const KEY = /^[a-z][a-z0-9-]{0,20}$/
/** A model id as the CLI takes it. It must not be able to pass for a command-line option. */
const MODEL_ID = /^[a-z0-9][a-z0-9.[\]-]{0,60}$/
const MODEL_KEYS = ['key', 'label', 'id']
const PICKER = 'ticket_model'
const EFFORT_PICKER = 'ticket_effort'

/** The empty id means "whatever this computer's Claude uses by default": no model is named. */
export const DEFAULT_MODELS = Object.freeze([
  Object.freeze({ key: 'default', label: 'Your default', id: '' }),
  Object.freeze({ key: 'fable', label: 'Fable 5.2', id: 'claude-fable-5-2' }),
  Object.freeze({ key: 'opus', label: 'Opus 5.5', id: 'claude-opus-5-5' }),
  Object.freeze({ key: 'sonnet', label: 'Sonnet 5.5', id: 'claude-sonnet-5-5' }),
  Object.freeze({ key: 'haiku', label: 'Haiku 5.5', id: 'claude-haiku-5-5' }),
])

/** Checks a `models` setting, or throws saying what is wrong with it. */
export function validateModels(raw) {
  const fail = (message) => {
    throw new Error(`ticket-desk: desk: models ${message}`)
  }
  if (!Array.isArray(raw) || raw.length === 0) fail('must be a non-empty list')
  const keys = new Set()
  return raw.map((entry, index) => {
    const where = `entry ${index + 1}`
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) fail(`${where} must be an object`)
    for (const key of Object.keys(entry)) {
      if (!MODEL_KEYS.includes(key)) fail(`${where} has an unknown key "${key}"`)
    }
    if (typeof entry.key !== 'string' || !KEY.test(entry.key)) fail(`${where}: key must be a short lowercase word`)
    if (keys.has(entry.key)) fail(`${where}: key "${entry.key}" is used twice`)
    keys.add(entry.key)
    if (typeof entry.label !== 'string' || entry.label.trim() === '' || entry.label.length > 40 || /[<>]/.test(entry.label)) {
      fail(`${where}: label must be 1 to 40 characters with no < or >`)
    }
    if (typeof entry.id !== 'string' || (entry.id !== '' && !MODEL_ID.test(entry.id))) {
      fail(`${where}: id must be a Claude model id, or empty for this computer's default`)
    }
    return { key: entry.key, label: entry.label.trim(), id: entry.id }
  })
}

const option = (model) => ({ text: { type: 'plain_text', text: model.label }, value: model.key })

/**
 * Puts the model menu beside Start work on a card that can be started. A card with no Start
 * button, or one that already has the menu, comes back as it was; so does any card when there
 * is only one model, since a menu of one is no choice.
 */
export function withModelPicker(blocks, models) {
  if (!Array.isArray(blocks) || !Array.isArray(models) || models.length < 2) return blocks
  return blocks.map((block) => {
    if (block?.type !== 'actions' || !Array.isArray(block.elements)) return block
    const start = block.elements.findIndex((element) => element.action_id === 'ticket_start')
    if (start === -1 || block.elements.some((element) => element.action_id === PICKER)) return block
    const select = {
      type: 'static_select',
      action_id: PICKER,
      placeholder: { type: 'plain_text', text: 'Model' },
      options: models.map(option),
      initial_option: option(models[0]),
    }
    return { ...block, elements: [...block.elements.slice(0, start + 1), select, ...block.elements.slice(start + 1)] }
  })
}


/** The model selected on the card whose button was pressed; the first in the list otherwise. */
export function chosenModel(payload, models) {
  const fallback = models[0]
  const values = payload?.state?.values
  if (!values || typeof values !== 'object') return fallback
  for (const block of Object.values(values)) {
    const selected = block?.[PICKER]?.selected_option?.value
    if (typeof selected === 'string') return models.find((model) => model.key === selected) ?? fallback
  }
  return fallback
}

/**
 * `model` asks which is in use; `model opus` (a key or a label, nothing more) changes it.
 * Anything longer is an ordinary sentence and is not this command.
 */
export function parseModelCommand(text, models) {
  const words = String(text ?? '').trim().replace(/\s+/g, ' ')
  if (!/^model( |$)/i.test(words)) return null
  const rest = words.slice(5).trim()
  if (rest === '') return { ask: true }
  const wanted = rest.toLowerCase()
  const model = models.find((entry) => entry.key === wanted || entry.label.toLowerCase() === wanted)
  if (model) return { model }
  // One unknown word is a mistyped model; several words are just a sentence starting "model".
  return /^\S+$/.test(rest) ? { unknown: rest } : null
}

/** A model's name for people, from its id. */
export function modelLabel(id, models) {
  if (!id) return 'your default model'
  return models.find((model) => model.id === id)?.label ?? id
}

/**
 * How hard Claude thinks about a job. These are the levels the Claude CLI itself takes; the
 * empty level means no level is passed and Claude uses its own default.
 */
export const EFFORTS = Object.freeze([
  Object.freeze({ key: 'default', label: 'Default effort', level: '' }),
  Object.freeze({ key: 'low', label: 'Low effort', level: 'low' }),
  Object.freeze({ key: 'medium', label: 'Medium effort', level: 'medium' }),
  Object.freeze({ key: 'high', label: 'High effort', level: 'high' }),
  Object.freeze({ key: 'xhigh', label: 'Extra high effort', level: 'xhigh' }),
  Object.freeze({ key: 'max', label: 'Maximum effort', level: 'max' }),
])

/** True for a level the CLI takes. The one check both the card and the command line go through. */
export const isEffortLevel = (level) => EFFORTS.some((effort) => effort.level !== '' && effort.level === level)

const effortOption = (effort) => ({ text: { type: 'plain_text', text: effort.label }, value: effort.key })

/**
 * Puts the effort menu on a card that can be started: after the model menu when there is one,
 * otherwise straight after Start work. Added once; a card with no Start button is left alone.
 */
export function withEffortPicker(blocks) {
  if (!Array.isArray(blocks)) return blocks
  return blocks.map((block) => {
    if (block?.type !== 'actions' || !Array.isArray(block.elements)) return block
    const start = block.elements.findIndex((element) => element.action_id === 'ticket_start')
    if (start === -1 || block.elements.some((element) => element.action_id === EFFORT_PICKER)) return block
    const model = block.elements.findIndex((element) => element.action_id === PICKER)
    const after = model === -1 ? start : model
    const select = {
      type: 'static_select',
      action_id: EFFORT_PICKER,
      placeholder: { type: 'plain_text', text: 'Effort' },
      options: EFFORTS.map(effortOption),
      initial_option: effortOption(EFFORTS[0]),
    }
    return { ...block, elements: [...block.elements.slice(0, after + 1), select, ...block.elements.slice(after + 1)] }
  })
}

/** The effort selected on the card whose button was pressed; the default otherwise. */
export function chosenEffort(payload) {
  const fallback = EFFORTS[0]
  const values = payload?.state?.values
  if (!values || typeof values !== 'object') return fallback
  for (const block of Object.values(values)) {
    const selected = block?.[EFFORT_PICKER]?.selected_option?.value
    if (typeof selected === 'string') return EFFORTS.find((effort) => effort.key === selected) ?? fallback
  }
  return fallback
}

const EFFORT_WORDS = { 'extra high': 'xhigh', 'extra-high': 'xhigh', maximum: 'max', med: 'medium' }

/** `effort` asks which is in use; `effort high` changes it. Anything longer is a sentence. */
export function parseEffortCommand(text) {
  const words = String(text ?? '').trim().replace(/\s+/g, ' ')
  if (!/^effort( |$)/i.test(words)) return null
  const rest = words.slice(6).trim().toLowerCase()
  if (rest === '') return { ask: true }
  const key = EFFORT_WORDS[rest] ?? rest
  const effort = EFFORTS.find((entry) => entry.key === key)
  if (effort) return { effort }
  return /^\S+$/.test(rest) ? { unknown: rest } : null
}

/** An effort level's name for people, in lower case for use mid-sentence. */
export function effortLabel(level) {
  const effort = EFFORTS.find((entry) => entry.level === level) ?? EFFORTS[0]
  return effort.label.toLowerCase()
}
