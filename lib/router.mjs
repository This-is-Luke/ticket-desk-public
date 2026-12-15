import { isAuthorised, isGlobalApprover, isValidIdentifier } from './config.mjs'
import { parseGitCommand } from './gitops.mjs'
import { DEFAULT_MODELS, parseEffortCommand, parseModelCommand } from './models.mjs'
import { isNoteIdentifier, parseNoteCommand } from './notes.mjs'
import { parsePlanCommand } from './planner.mjs'
import { parseFailedCommand } from './qa-failed.mjs'
import { isValidSha } from './release.mjs'

const DEPLOY_ACTIONS = { deploy_promote: false, deploy_rollback: true }
const MAX_FILES = 10
const IGNORE = { kind: 'ignore' }
const LINK = /^link\s+([a-z][a-z0-9-]{0,30})$/
const LINK_DESK = /^link\s+desk$/
const CARD = /^card\s+([A-Za-z][A-Za-z0-9]{0,9}-[0-9]{1,7})$/
const NEW_PROJECT = /^new project(\s|$)/i
const TOKEN = /^[0-9a-f]{32}$/
/** Buttons a project's approver may press in that project's channel, and what each means. */
const PROJECT_BUTTONS = {
  git_confirm: 'git-confirm',
  git_cancel: 'git-cancel',
  plan_approve: 'plan-approve',
  plan_cancel: 'plan-cancel',
  wrap_merge: 'wrap-merge',
  wrap_skip: 'wrap-skip',
  wrap_cancel: 'wrap-cancel',
  ship_go: 'ship-go',
  // A card offering several ways of shipping has one button per way, and Slack refuses a block
  // whose buttons share an action id. Which way was pressed travels in the value, not the id.
  ship_go_2: 'ship-go',
  ship_go_3: 'ship-go',
  ship_cancel: 'ship-cancel',
  // The Start button on the card a task gets when QA fails it. It is its own button rather than
  // the ticket card's `ticket_start`, because that card is a top-level post and this one sits in
  // the thread: the thread it belongs to is the card's own `thread_ts`, not its message ts.
  retry_start: 'retry-start',
}
/** The two buttons on a card made from a note. They exist only while notes are turned on. */
const NOTE_BUTTONS = { note_start: 'note-start', note_dismiss: 'note-dismiss' }
/** Buttons only an approver of the desk itself may press, and only in the control channel. */
const DESK_BUTTONS = {
  new_project_confirm: 'new-project-confirm',
  new_project_cancel: 'new-project-cancel',
}

const controlChannel = (config) => config?.projects?.desk?.controlChannelId ?? null

/** Decides what a button press means. Pure: no Slack calls, no side effects. */
export function routeInteraction(config, payload = {}) {
  if (payload.type !== 'block_actions') return { kind: 'ignore' }
  const action = payload.actions?.[0] ?? {}
  const actionId = action.action_id ?? ''
  const isDeploy = Object.hasOwn(DEPLOY_ACTIONS, actionId)
  const isProjectButton = Object.hasOwn(PROJECT_BUTTONS, actionId)
  const isDeskButton = Object.hasOwn(DESK_BUTTONS, actionId)
  const isNoteButton = Object.hasOwn(NOTE_BUTTONS, actionId) && !!config?.notes
  if (!isDeploy && !isProjectButton && !isDeskButton && !isNoteButton && actionId !== 'ticket_start' && actionId !== 'ticket_dismiss') {
    return { kind: 'ignore' }
  }
  const userId = payload.user?.id
  const channelId = payload.channel?.id

  if (isDeskButton) {
    // The desk's own buttons exist in one place and answer one kind of person. Anywhere else,
    // or from anyone else, they are nothing: not even a refusal that confirms the channel.
    if (typeof channelId !== 'string' || channelId === '' || channelId !== controlChannel(config)) return { kind: 'ignore' }
    if (!isGlobalApprover(config, userId)) return { kind: 'denied-desk', userId, channelId }
    if (!TOKEN.test(String(action.value ?? '')) || !payload.message?.ts) return { kind: 'ignore' }
    return {
      kind: DESK_BUTTONS[actionId],
      token: action.value,
      channelId,
      messageTs: payload.message.ts,
      threadTs: payload.message.thread_ts || payload.message.ts,
    }
  }
  // A button in a channel no linked project owns is not this desk's business at all.
  const project = config?.projects?.byChannel(channelId) ?? null
  if (!project) return { kind: 'ignore' }
  if (!isAuthorised(config, { userId, channelId })) {
    return { kind: 'denied', userId, channelId, projectId: project.id }
  }

  const threadTs = payload.message?.ts
  if (isNoteButton) {
    // The value is only ever the desk-made identifier: what the card stands for is read from
    // this computer's own record of it, never from the press.
    if (!isNoteIdentifier(action.value) || !threadTs) return { kind: 'ignore' }
    return { kind: NOTE_BUTTONS[actionId], identifier: action.value, threadTs, projectId: project.id }
  }
  if (isProjectButton) {
    if (typeof action.value !== 'string' || action.value === '' || action.value.length > 2000 || !threadTs) {
      return { kind: 'ignore' }
    }
    return {
      kind: PROJECT_BUTTONS[actionId],
      value: action.value,
      messageTs: threadTs,
      threadTs: payload.message.thread_ts || threadTs,
      projectId: project.id,
    }
  }
  if (isDeploy) {
    if (project.release !== true) return { kind: 'ignore' }
    if (!isValidSha(action.value) || !threadTs) return { kind: 'ignore' }
    return {
      kind: 'promote',
      sha: action.value,
      rollback: DEPLOY_ACTIONS[action.action_id],
      threadTs,
      projectId: project.id,
    }
  }
  if (!isValidIdentifier(action.value) || !threadTs) return { kind: 'ignore' }
  if (action.action_id === 'ticket_dismiss') {
    return { kind: 'dismiss', identifier: action.value, threadTs, projectId: project.id }
  }
  return {
    kind: 'start',
    identifier: action.value,
    threadTs,
    instruction: '',
    projectId: project.id,
  }
}

function sharedFiles(event) {
  return (Array.isArray(event.files) ? event.files : [])
    .slice(0, MAX_FILES)
    .map((file) => ({
      id: String(file.id ?? ''),
      name: String(file.name ?? ''),
      size: Number(file.size) || 0,
      url: String(file.url_private_download ?? file.url_private ?? ''),
    }))
    .filter((file) => file.id && file.url)
}

/**
 * Decides what a channel message means. Pure: no Slack calls, no side effects.
 *
 * Only two voices count in a project's channel. An approver's own messages are requests: a
 * reply continues that thread's session, a top-level message starts a new one. This app's own
 * top-level posts are cards to look at (for files to copy into the thread) and are never
 * treated as a request. A channel no project owns can carry one thing: `link <project-id>`
 * from an approver of the desk itself.
 */
export function routeMessage(config, event = {}, { botId = '' } = {}) {
  if (event.type !== 'message') return IGNORE
  const topLevel = !event.thread_ts || event.thread_ts === event.ts
  const project = config?.projects?.byChannel(event.channel) ?? null

  if (event.bot_id) {
    const ownCard =
      botId !== '' &&
      event.bot_id === botId &&
      topLevel &&
      project !== null &&
      (!event.subtype || event.subtype === 'bot_message')
    return ownCard ? { kind: 'card', threadTs: event.ts, projectId: project.id } : IGNORE
  }

  if (event.subtype && event.subtype !== 'file_share') return IGNORE

  const text = String(event.text ?? '').trim()
  const files = sharedFiles(event)
  const command = files.length === 0 ? text.toLowerCase() : ''

  if (typeof event.channel === 'string' && event.channel !== '' && event.channel === controlChannel(config)) {
    // The control channel manages the desk itself, so it answers only the desk's own approvers
    // (design-control invariant 14), and only to a fixed handful of commands.
    if (!isGlobalApprover(config, event.user)) return IGNORE
    if (!topLevel || (!text && files.length === 0)) return IGNORE
    const base = { channelId: event.channel, threadTs: event.ts }
    if (command === 'projects') return { kind: 'desk-projects', ...base }
    if (command === 'help') return { kind: 'desk-help', ...base }
    if (NEW_PROJECT.test(text)) return { kind: 'new-project', text, files, ...base }
    return { kind: 'desk-unknown', ...base }
  }

  if (!project) {
    if (!isGlobalApprover(config, event.user)) return IGNORE
    if (typeof event.channel !== 'string' || event.channel === '') return IGNORE
    // `desk` is not a project: it makes this channel the desk's control channel.
    if (files.length === 0 && LINK_DESK.test(text)) {
      return { kind: 'link-desk', channelId: event.channel, threadTs: event.thread_ts || event.ts }
    }
    // Matched against the text as written, not lowercased: a project id is lowercase by rule.
    const link = files.length === 0 ? LINK.exec(text) : null
    if (!link) return IGNORE
    return {
      kind: 'link',
      projectId: link[1],
      channelId: event.channel,
      threadTs: event.thread_ts || event.ts,
    }
  }
  if (!isAuthorised(config, { userId: event.user, channelId: event.channel })) return IGNORE
  if (!text && files.length === 0) return IGNORE
  const projectId = project.id

  if (topLevel) {
    // `note: …` asks for cards, never a session, and only on a desk with notes turned on. With
    // notes off it is an ordinary message, exactly as it was before notes existed.
    if (config?.notes) {
      const note = parseNoteCommand(text)
      if (note) return { kind: 'note', note: note.note, files: files.length, threadTs: event.ts, projectId }
    }
    if (command === 'status') return { kind: 'desk-status', threadTs: event.ts, projectId }
    // `link …` typed in a channel a project already owns is answered, not run. It is the one
    // command whose whole point is being typed in whichever channel you are sitting in, so
    // getting the channel wrong is ordinary — and starting a Claude session whose instruction
    // is the words "link dawn-maps" is not what anybody meant by it.
    const link = files.length === 0 ? LINK.exec(text) : null
    if (link) return { kind: 'link-taken', wanted: link[1], threadTs: event.ts, projectId }
    // The fixed commands. Each is the whole message or it is not that command: "git status of
    // the footer work" is a request for a session, not a git command.
    if (files.length === 0) {
      const git = parseGitCommand(text)
      if (git === 'pull' || git === 'push') return { kind: 'git-ask', verb: git, threadTs: event.ts, inThread: false, projectId }
      if (git) return { kind: 'git-read', verb: git, threadTs: event.ts, projectId }
      const card = CARD.exec(text)
      if (card) return { kind: 'card-request', identifier: card[1].toUpperCase(), threadTs: event.ts, projectId }
    }
    const plan = parsePlanCommand(text)
    if (plan) return { kind: 'plan', request: plan.request, files, threadTs: event.ts, projectId }
    return { kind: 'direct', threadTs: event.ts, text, files, projectId }
  }
  // In a session's thread `push` means that session's own branch, behind the same confirm card.
  if (command === 'push') return { kind: 'git-ask', verb: 'push', threadTs: event.thread_ts, inThread: true, projectId }
  if (command === 'stop') return { kind: 'stop', threadTs: event.thread_ts, projectId }
  if (command === 'status') return { kind: 'status', threadTs: event.thread_ts, projectId }
  if (command === 'terminal') return { kind: 'terminal', threadTs: event.thread_ts, projectId }
  if (command === 'close') return { kind: 'close', threadTs: event.thread_ts, projectId }
  if (command === 'wrap') return { kind: 'wrap', threadTs: event.thread_ts, projectId }
  if (files.length === 0) {
    // `failed` says QA has failed this task. The reason travels as data — it is written on the
    // ticket and handed to the next attempt, and it is never a command (invariant 9). Only this
    // project's approvers reach this line at all, which is the gate the command needs.
    const failed = parseFailedCommand(text)
    if (failed) {
      return {
        kind: 'failed',
        reason: failed.reason,
        go: failed.go,
        userId: event.user,
        threadTs: event.thread_ts,
        projectId,
      }
    }
    const model = parseModelCommand(text, config?.projects?.models ?? DEFAULT_MODELS)
    if (model?.ask) return { kind: 'model', modelKey: '', threadTs: event.thread_ts, projectId }
    if (model?.model) return { kind: 'model', modelKey: model.model.key, threadTs: event.thread_ts, projectId }
    if (model?.unknown) return { kind: 'model', modelKey: null, unknown: model.unknown, threadTs: event.thread_ts, projectId }
    const effort = parseEffortCommand(text)
    if (effort?.ask) return { kind: 'effort', effortKey: '', threadTs: event.thread_ts, projectId }
    if (effort?.effort) return { kind: 'effort', effortKey: effort.effort.key, threadTs: event.thread_ts, projectId }
    if (effort?.unknown) return { kind: 'effort', effortKey: null, unknown: effort.unknown, threadTs: event.thread_ts, projectId }
  }
  if (command === 'reopen') return { kind: 'reopen', threadTs: event.thread_ts, projectId }
  if (command === 'ship') return { kind: 'ship-offer', threadTs: event.thread_ts, projectId }
  return { kind: 'chat', threadTs: event.thread_ts, text, files, projectId }
}
