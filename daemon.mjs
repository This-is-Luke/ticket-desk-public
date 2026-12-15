#!/usr/bin/env node
/**
 * Ticket desk daemon — runs on one person's computer and serves several projects at once.
 *
 * Every project is one repository, one Slack channel, one Linear source and one set of
 * approvers. Requests reach the desk through two doors, and the project's approvers hold both
 * keys:
 *
 *   Linear  A ticket arrives as a card in that project's channel — posted by this daemon's own
 *           poll intake, or by a cloud webhook. Its attached files are copied into the card's
 *           thread so they can be read in Slack. Nothing runs until an approver presses Start
 *           work or replies in the thread.
 *   Slack   A top-level message from an approver in a project's channel starts a session
 *           straight away, with any files attached to it.
 *
 * A worktree project runs each request in its own git worktree. An in-place project runs in the
 * checkout itself, one session at a time. Either way Claude Code runs headless, posts the result
 * back to the thread, and carries the same session on with each further reply.
 *
 * Thread commands: `stop` ends the running turn · `status` says what it is doing ·
 * `terminal` opens the session in a terminal window on this PC · `close` ends the session,
 * shuts its windows, gives its workspace back and writes the record · `reopen` brings a closed
 * one back · `failed` says QA failed the task: the attempt is closed and recorded, the ticket
 * goes back to the start of the board, and a fresh attempt waits behind a Start button.
 * Channel commands: `status` says whether this PC is on and what it is running ·
 * `link <project-id>` in a channel no project owns gives that project this channel ·
 * `wrap` in a thread writes a handover, offers to merge, then closes · `model <name>` in a
 * thread changes which Claude model the next turn uses, and `effort <level>` how hard it
 * thinks (a card's two menus set both at the start) ·
 * `git status` / `git log` / `git diff` / `branches` answer at once · `pull` / `push` ask first ·
 * `card <TICKET>` brings up a ticket · `plan: …` proposes tickets · `note: …` turns a typed note
 * into task cards with a model on this PC, when notes are turned on (lib/notes.mjs). The control channel
 * (`link desk`) lists projects and creates new ones. See docs/design-control.md.
 *
 * This file is wiring: Slack socket -> router -> handlers. The thinking lives in lib/.
 */

import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { extractAttachments } from './lib/linear-attachments.mjs'
import { buildArchive, writeArchive } from './lib/archive.mjs'
import {
  downloadLinearFile,
  downloadSlackFile,
  planDownloads,
  uploadToSlack,
} from './lib/attachments.mjs'
import { DEFAULT_PROFILE_NAMES, loadConfig, withoutSecrets } from './lib/config.mjs'
import { describeStreamEvent, runClaude } from './lib/claude-runner.mjs'
import { cloudCheckDue, cloudReadiness } from './lib/cloud.mjs'
import { createControl } from './lib/control.mjs'
import { chunkForSlack, toSlackMrkdwn } from './lib/format.mjs'
import { startHeartbeat } from './lib/heartbeat.mjs'
import { startJiraIntake } from './lib/intake-jira.mjs'
import { startIntake } from './lib/intake-linear.mjs'
import { startNotesFolder } from './lib/intake-notes.mjs'
import { commentOnJiraIssue, fetchJiraTicket, jiraAuth, moveJiraIssue } from './lib/jira.mjs'
import { fetchTicket } from './lib/linear.mjs'
import {
  createIssue,
  createProject,
  fetchIssueMeta,
  findProject,
  findTeam,
  setIssueState,
} from './lib/linear-write.mjs'
import {
  EFFORTS,
  chosenEffort,
  chosenModel,
  effortLabel,
  modelLabel,
  withEffortPicker,
  withModelPicker,
} from './lib/models.mjs'
import { buildNotePrompt, createNotes, isNoteIdentifier } from './lib/notes.mjs'
import { notifyRequester } from './lib/outcome.mjs'
import { PLANNING_RULES, PLANNING_SETTINGS } from './lib/planner.mjs'
import { detectPlatform, terminalCommand } from './lib/platform.mjs'
import { buildDirectPrompt, buildFollowUpPrompt, buildStartPrompt, buildTicketNews, withFreshInstructions } from './lib/prompt.mjs'
import { addProject, instructionsPath, linkDesk, linkProject, loadProjects } from './lib/projects.mjs'
import { createQaFailed } from './lib/qa-failed.mjs'
import { buildPromoteCommand } from './lib/release.mjs'
import { routeInteraction, routeMessage } from './lib/router.mjs'
import { REPORT_KEPT, cutReport, inPlaceConflict, reopenAttempt, reopenedSession, resolveProject } from './lib/sessions.mjs'
import { parseEnvFile } from './lib/setup.mjs'
import { openSocket, slackApi } from './lib/slack.mjs'
import { openStore } from './lib/store.mjs'
import { fetchTicketContext } from './lib/ticket-context.mjs'
import { describeMerge, executeMerge } from './lib/gitops.mjs'
import { HANDOVER_RULES, HANDOVER_SETTINGS, buildHandoverPrompt, buildWrapCard, cutHandover } from './lib/wrap.mjs'
import { closeSessionTerminals } from './lib/terminals.mjs'
import { prepareWorkspace, releaseWorkspace, sessionCommits, shipTargets } from './lib/worktree.mjs'
import { buildHeldMessage, buildShipBusyReply, buildShipCard, buildShipFailureText, parseShipButtonValue, parseShipVerdict, runShipScript, shipFailureKind, shipVariant, splitTicketNote, startShipHeartbeat, withShipRule } from './lib/ship.mjs'

const run = promisify(execFile)
const PROGRESS_EVERY_MS = 20_000
const MAX_RESULT_CHUNKS = 6
const CLOSE_WAIT_MS = 15_000
/** How long a thread's copied files are kept once no open session names them. */
const ATTACHMENT_KEEP_DAYS = 7

/**
 * The env file is read here, by the desk itself, when TICKET_DESK_ENV_FILE names it. Handed
 * over by the service manager instead, every token would sit in this process's environment,
 * where anything running as the same person can read it from /proc.
 */
function readOwnEnv() {
  const file = String(process.env.TICKET_DESK_ENV_FILE ?? '').trim()
  if (!file) return process.env
  return { ...process.env, ...parseEnvFile(fs.readFileSync(file, 'utf8')) }
}

const config = loadConfig(readOwnEnv())
const store = openStore(config.stateDir)
const platform = detectPlatform({})
const logDir = path.join(config.stateDir, 'logs')
const attachRoot = path.join(config.stateDir, 'attachments')
fs.mkdirSync(logDir, { recursive: true, mode: 0o700 })
fs.mkdirSync(attachRoot, { recursive: true, mode: 0o700 })

/** threadTs -> { child, queue: {text, files}[], last, since, projectId } for turns in flight. */
const running = new Map()
/** Card threads whose files are being copied right now, so one card is never copied twice. */
const mirroring = new Set()
/** projectId -> threads that have claimed it but whose session is not yet recorded as started. */
const claiming = new Map()
/** Threads part way through `close`. A turn started now would be released out from under it. */
const closing = new Set()
let botId = ''
/** Ticket intake, Linear's and Jira's; started once at boot. */
let intake = null
/**
 * The Jira account, or null when Jira is not set up. A JIRA_SITE that is not a plain https
 * address throws here, so the desk refuses to start rather than send the token somewhere odd.
 */
const jira = jiraAuth(config)

const slack = (method, body) => slackApi(config.botToken, method, body)
const post = (channel, threadTs, text) =>
  slack('chat.postMessage', { channel, thread_ts: threadTs, text, unfurl_links: false })
/** Says something in a project's own channel. Every Slack call takes its channel this way. */
const tell = (project, threadTs, text) => post(project.channelId, threadTs, text)

function minutes(ms) {
  const total = Math.round(ms / 1000)
  return total < 60 ? `${total}s` : `${Math.floor(total / 60)}m ${total % 60}s`
}

/** Finds the ticket a thread belongs to by reading the card this app posted. */
async function ticketFromThread(project, threadTs) {
  const { messages } = await slack('conversations.replies', {
    channel: project.channelId,
    ts: threadTs,
    limit: 1,
    include_all_metadata: true,
  })
  const parent = messages?.[0]
  if (!parent || parent.bot_id !== botId) return null
  if (parent.metadata?.event_type !== 'windowshop_ticket') return null
  const cardText = parent.blocks?.find((block) => block.type === 'section')?.text?.text ?? ''
  return { ...(parent.metadata.event_payload ?? {}), cardText }
}

/**
 * Finds the note task a thread belongs to: the card must be this app's own, its project this
 * one, and the task one this computer recorded when it made the card. Null otherwise.
 */
async function noteFromThread(project, threadTs) {
  if (!config.notes) return null
  const { messages } = await slack('conversations.replies', {
    channel: project.channelId,
    ts: threadTs,
    limit: 1,
    include_all_metadata: true,
  })
  const parent = messages?.[0]
  if (!parent || parent.bot_id !== botId) return null
  if (parent.metadata?.event_type !== 'ticket_desk_note') return null
  const identifier = parent.metadata.event_payload?.identifier
  if (!isNoteIdentifier(identifier)) return null
  const record = store.getNote(identifier)
  if (!record || record.projectId !== project.id) return null
  return { identifier, title: record.title, brief: record.brief, evidence: record.evidence, verified: record.verified === true }
}

async function loadTicket(identifier, card = null, project = null) {
  try {
    // Read from the tracker the project's tickets live in, with that tracker's own account.
    const live =
      project?.intake?.kind === 'jira'
        ? await fetchJiraTicket(jira, identifier)
        : await fetchTicket(config.linearApiKey, identifier)
    if (live) return live
  } catch (error) {
    console.error('ticket-desk:', error.message)
  }
  // No key (or the tracker is unreachable): work from the card Slack already shows.
  return {
    id: card?.id ?? '',
    identifier,
    title: card?.title ?? '',
    description: card?.cardText
      ? `(Copied from the Slack card; long tickets are cut short there.)\n${card.cardText}`
      : '(The ticket text could not be read on this PC. Say so in your report and ask for it to be pasted here.)',
    url: card?.url ?? '',
    creator: '',
  }
}

const attachDir = (identifier) => path.join(attachRoot, identifier)

/** Today, as the attachment budget counts days. UTC, so a restart cannot turn the day back. */
const today = () => new Date().toISOString().slice(0, 10)

/**
 * Saves a ticket's Linear attachments on this PC. Already-saved files are kept as they are.
 * Never throws: whatever could not be fetched comes back in `skipped` with the reason.
 *
 * Nobody has to act for this to happen — a card is posted and its files copied as soon as the
 * ticket is filed — so what one project's tickets may put on this computer in a day is capped,
 * and a file refused for that reason says so like any other.
 */
async function saveTicketFiles(project, identifier, description) {
  const plan = planDownloads(extractAttachments(description), attachDir(identifier))
  const saved = []
  const skipped = [...plan.skipped]
  const day = today()
  for (const item of plan.wanted) {
    try {
      if (!fs.existsSync(item.dest)) {
        const spent = store.attachmentBytesOn(project.id, day)
        if (spent >= config.attachmentDayMaxBytes) {
          skipped.push({
            name: item.name,
            reason: `${project.name} has reached its limit for files copied here today`,
          })
          continue
        }
        await downloadLinearFile({
          url: item.url,
          apiKey: config.linearApiKey,
          dest: item.dest,
          maxBytes: config.attachmentMaxBytes,
        })
        store.addAttachmentBytes(project.id, day, fs.statSync(item.dest).size)
      }
      saved.push({ name: item.name, path: item.dest })
    } catch (error) {
      skipped.push({ name: item.name, reason: error.message })
    }
  }
  return { saved, skipped }
}

/**
 * Clears copied ticket files no open thread is using any more. A card that was dismissed, or
 * never started, leaves its files on disk otherwise, and only `close` ever removed any.
 */
function sweepAttachments() {
  const keep = new Set(store.openIdentifiers())
  const cutoff = Date.now() - ATTACHMENT_KEEP_DAYS * 24 * 60 * 60 * 1000
  for (const entry of fs.readdirSync(attachRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || keep.has(entry.name)) continue
    const dir = path.join(attachRoot, entry.name)
    try {
      if (fs.statSync(dir).mtimeMs < cutoff) fs.rmSync(dir, { recursive: true, force: true })
    } catch (error) {
      console.error(`ticket-desk: could not clear ${dir}:`, error.message)
    }
  }
}

/** Saves files uploaded with a Slack message. Same contract as saveTicketFiles. */
async function saveSlackFiles(identifier, files) {
  if (files.length === 0) return { saved: [], skipped: [] }
  const dir = attachDir(identifier)
  const already = fs.existsSync(dir) ? fs.readdirSync(dir).length : 0
  const plan = planDownloads(files, dir, { startAt: already + 1 })
  const saved = []
  const skipped = [...plan.skipped]
  for (const item of plan.wanted) {
    try {
      await downloadSlackFile({
        url: item.url,
        botToken: config.botToken,
        dest: item.dest,
        maxBytes: config.attachmentMaxBytes,
      })
      saved.push({ name: item.name, path: item.dest })
    } catch (error) {
      skipped.push({ name: item.name, reason: error.message })
    }
  }
  return { saved, skipped }
}

const skippedNote = (skipped) =>
  skipped.map((entry) => `• ${toSlackMrkdwn(entry.name)} — ${toSlackMrkdwn(entry.reason)}`).join('\n')

/**
 * Copies a new ticket card's attachments into its thread, so they can be read in Slack before
 * anyone decides. Runs once per card; says plainly when it cannot do it.
 */
async function mirrorCard(project, threadTs) {
  if (store.isMirrored(threadTs) || mirroring.has(threadTs)) return
  mirroring.add(threadTs)
  try {
    await copyCardFiles(project, threadTs)
  } finally {
    mirroring.delete(threadTs)
  }
}

/** A failure before the end leaves the card unmarked, so the next start tries again. */
async function copyCardFiles(project, threadTs) {
  const card = await ticketFromThread(project, threadTs)
  if (!card || !(card.attachments > 0)) return

  if (!config.linearApiKey) {
    store.markMirrored(threadTs)
    await tell(
      project,
      threadTs,
      ':paperclip: This ticket has files, but this PC has no Linear API key, so they cannot be copied here. Open the ticket in Linear to read them.'
    )
    return
  }
  // `fetchTicket` answers null for an identifier it will not look up at all — an older card, or
  // one whose payload was cut short. Said once and marked done, so every restart's catch-up
  // sweep does not try it again.
  const ticket = await fetchTicket(config.linearApiKey, card.identifier)
  if (!ticket) {
    store.markMirrored(threadTs)
    await tell(
      project,
      threadTs,
      ':paperclip: This card does not name a ticket this PC can read, so its files were not copied here. Open the ticket in Linear to see them.'
    )
    return
  }
  const { saved, skipped } = await saveTicketFiles(project, card.identifier, ticket.description)
  for (const file of saved) {
    try {
      await uploadToSlack({
        api: slack,
        channel: project.channelId,
        threadTs,
        file: file.path,
        title: file.name,
      })
    } catch (error) {
      await tell(
        project,
        threadTs,
        `:warning: The files are saved on the PC but could not be posted here: ${error.message}. (The Slack app needs the \`files:write\` permission.)`
      )
      break
    }
  }
  if (skipped.length > 0) {
    await tell(project, threadTs, `:paperclip: Not copied:\n${skippedNote(skipped)}`)
  }
  store.markMirrored(threadTs)
}

/** Cards that arrived in a project's channel while this PC was off still get their files. */
/** The menus a card that can be started carries: which model, and how much effort. */
const withPickers = (blocks) => withEffortPicker(withModelPicker(blocks, config.projects.models))

/**
 * Puts the model and effort menus on a ticket card that is waiting to be started and lacks them.
 * Cards posted by the webhook arrive without it; this is where they get it.
 */
async function addModelPicker(project, message) {
  const blocks = message?.blocks ?? []
  if (message?.bot_id !== botId) return
  const withPicker = withPickers(blocks)
  if (withPicker === blocks || JSON.stringify(withPicker) === JSON.stringify(blocks)) return
  await slack('chat.update', {
    channel: project.channelId,
    ts: message.ts,
    text: message.text ?? 'Ticket',
    blocks: withPicker,
  })
}

async function addModelPickerTo(project, threadTs) {
  const { messages } = await slack('conversations.replies', { channel: project.channelId, ts: threadTs, limit: 1 })
  await addModelPicker(project, messages?.[0])
}

async function mirrorMissedCards(project) {
  const { messages = [] } = await slack('conversations.history', {
    channel: project.channelId,
    limit: 30,
    include_all_metadata: true,
  })
  for (const message of messages) {
    // Cards still waiting from before this version, or from while the PC was off.
    await addModelPicker(project, message).catch((error) =>
      console.error('ticket-desk: could not add the model menu:', error.message)
    )
    const waiting =
      message.bot_id === botId &&
      message.metadata?.event_type === 'windowshop_ticket' &&
      message.metadata.event_payload?.attachments > 0 &&
      (message.blocks ?? []).some((block) => block.type === 'actions')
    if (waiting) {
      await mirrorCard(project, message.ts).catch((error) =>
        console.error('ticket-desk:', error.message)
      )
    }
  }
}

/** Is this program on the PATH? lib/platform.mjs asks before naming a terminal to open. */
function onPath(file) {
  if (String(file).includes('/')) return fs.existsSync(file)
  for (const dir of String(process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue
    try {
      fs.accessSync(path.join(dir, file), fs.constants.X_OK)
      return true
    } catch {
      // not in this folder
    }
  }
  return false
}

/**
 * Opens one terminal window on this computer. lib/platform.mjs decides what to run for this
 * operating system; a machine with no terminal to open is reported, not hidden.
 */
function openWindow({ title, cwd, command }) {
  let plan
  try {
    plan = terminalCommand(platform, { title, cwd, command }, { which: onPath })
  } catch (error) {
    console.error('ticket-desk: no terminal window:', error.message)
    return false
  }
  if (!plan) {
    console.warn(`ticket-desk: no terminal window: nothing to open one with on ${platform}`)
    return false
  }
  try {
    // Invariant 5 holds for anything this desk starts, a terminal window included: the window
    // belongs to the owner and runs with their own permissions, but the desk's tokens are not
    // theirs to hand on.
    spawn(plan.file, plan.args, { detached: true, stdio: 'ignore', env: withoutSecrets(process.env) })
      .on('error', (error) => console.error('ticket-desk: no terminal window:', error.message))
      .unref()
    return true
  } catch (error) {
    console.error('ticket-desk: no terminal window:', error.message)
    return false
  }
}

/**
 * A trusted project's standing instructions: its own CLAUDE.md, read from the owner's checkout
 * rather than from a session's working copy, or the owner's own file when the project names
 * one. Either way, somewhere a session cannot change what the next one is told.
 */
function projectInstructions(project) {
  if (project?.trustInstructions !== true) return ''
  try {
    return fs.readFileSync(instructionsPath(project), 'utf8')
  } catch {
    return ''
  }
}

async function runTurn(project, threadTs, session, prompt, state) {
  const logFile = path.join(logDir, `${session.identifier}.log`)
  const log = fs.createWriteStream(logFile, { flags: 'a', mode: 0o600 })

  log.write(`\n===== ${new Date().toISOString()} · ${session.started ? 'reply' : 'start'} =====\n${prompt}\n\n`)
  if (!session.started && config.openTerminal) {
    openWindow({
      title: `Ticket ${session.identifier}`,
      cwd: session.dir,
      command: ['tail', '-n', '+1', '-f', logFile],
    })
  }

  const status = await tell(
    project,
    threadTs,
    `:hammer_and_wrench: Working on *${session.identifier}* in \`${session.dir}\` (branch \`${session.branch}\`).`
  )
  let lastUpdate = 0
  // Read afresh at the start of every turn: `model <name>` may have changed it since the last.
  session.model = store.get(threadTs)?.model ?? session.model ?? ''
  session.effort = store.get(threadTs)?.effort ?? session.effort ?? ''
  const filesDir = attachDir(session.identifier)
  // Made before every turn, so the session can always read it and a session tool can save the
  // ticket's files into it mid-turn (a folder created later would not be readable until the next).
  fs.mkdirSync(filesDir, { recursive: true, mode: 0o700 })
  // A resumed session keeps the instructions it was started with, so a CLAUDE.md that has
  // changed since is handed over in the prompt. The log keeps the approver's words only.
  const instructions = projectInstructions(project)
  const fresh = withFreshInstructions(prompt, {
    project,
    instructions,
    seen: store.get(threadTs)?.instructionsStamp ?? session.instructionsStamp,
    resumed: session.started === true,
  })
  // The same for the ship verdict, which lives in the desk's own rules: a session that was
  // open before its project had a ship step is asked for it once.
  const shipRuleFor = withShipRule(fresh.prompt, { project, resumed: session.started === true, told: (store.get(threadTs)?.shipTold ?? session.shipTold) === true })
  if (fresh.prompt !== prompt) log.write('(the project\'s changed standing instructions were handed over with this turn)\n\n')
  const result = await runClaude({
    config,
    project,
    cwd: session.dir,
    sessionId: session.sessionId,
    resume: session.started,
    prompt: shipRuleFor.prompt,
    direct: session.direct === true,
    model: session.model || '',
    effort: session.effort || '',
    instructions,
    addDirs: [filesDir],
    filesDir,
    onChild: (child) => {
      state.child = child
    },
    onEvent: (event) => {
      const line = describeStreamEvent(event)
      if (!line) return
      state.last = line
      log.write(`${line}\n`)
      if (Date.now() - lastUpdate < PROGRESS_EVERY_MS) return
      lastUpdate = Date.now()
      slack('chat.update', {
        channel: project.channelId,
        ts: status.ts,
        text: `:hammer_and_wrench: Working on *${session.identifier}* · ${minutes(
          Date.now() - state.since
        )} · ${toSlackMrkdwn(line)}`,
      }).catch(() => {})
    },
  })
  state.child = null

  log.write(`\n----- result (${result.ok ? 'ok' : 'failed'}) -----\n${result.text}\n`)
  log.end()

  // A session exists once Claude has accepted the first turn, even if that turn ended badly.
  // Its last report is kept so the record and the requester's ticket can both carry it.
  session.started = true
  session.lastReport = cutReport(result.text, REPORT_KEPT)
  // The verdict is the last line of a report and the kept report is its first part, so a long
  // report would lose it: it is kept on its own, for `ship` to offer the card again later.
  session.shipReady = parseShipVerdict(result.text).ready
  session.instructionsStamp = fresh.stamp
  session.shipTold = shipRuleFor.told
  // Merged into whatever is on file rather than written over it: a `close` that landed while
  // this turn ran has already recorded the thread as closed, and that must stand.
  // The model and the effort are the fields changed from outside while a turn runs (`model`,
  // `effort`), so the copy on file wins over the one this turn started with.
  session.model = store.get(threadTs)?.model ?? session.model
  session.effort = store.get(threadTs)?.effort ?? session.effort
  store.set(threadTs, { ...store.get(threadTs), ...session })

  const chunks = chunkForSlack(toSlackMrkdwn(result.text))
  const footer = [
    result.ok ? ':white_check_mark: Done' : ':warning: Did not finish cleanly',
    minutes(result.durationMs),
    typeof result.costUsd === 'number' ? `$${result.costUsd.toFixed(2)}` : '',
    'reply here to continue',
    `at the PC: \`cd ${session.dir} && claude --resume ${session.sessionId}\``,
  ].filter(Boolean)
  await slack('chat.update', { channel: project.channelId, ts: status.ts, text: footer.join(' · ') })
  for (const chunk of chunks.slice(0, MAX_RESULT_CHUNKS)) await tell(project, threadTs, chunk)
  if (chunks.length > MAX_RESULT_CHUNKS) {
    await tell(project, threadTs, `…cut short. The full output is in \`${logFile}\`.`)
  }
  return result
}

function claim(projectId, threadTs) {
  const held = claiming.get(projectId) ?? new Set()
  held.add(threadTs)
  claiming.set(projectId, held)
}

function unclaim(projectId, threadTs) {
  const held = claiming.get(projectId)
  if (!held) return
  held.delete(threadTs)
  if (held.size === 0) claiming.delete(projectId)
}

/**
 * Starts a session in one project, or carries it on. One turn at a time per thread: anything
 * said while a turn is in flight is queued and sent as the next turn.
 * `identifier` is known for button presses only. `direct` marks an approver's own top-level
 * message, which may start a session without a ticket card.
 * `onAccepted` is awaited once every refusal has been passed and the session exists, so a
 * caller can mark its card as started at the moment that becomes true and not before.
 */
async function converse(
  project,
  threadTs,
  { text = '', files = [], identifier = '', direct = false, onAccepted = null, model = '', effort = '' } = {}
) {
  const active = running.get(threadTs)
  if (active) {
    active.queue.push({ text, files })
    await tell(project, threadTs, 'Still working — I will pass that on as soon as this turn ends.')
    return
  }
  if (closing.has(threadTs)) {
    await tell(project, threadTs, ':lock: This thread is being closed. Reply `reopen` once it is.')
    return
  }
  // A ship is running here: the desk answers with where it is and holds the message.
  const ship = shipping.get(threadTs)
  if (ship) {
    ship.held.push({ text, files })
    await tell(project, threadTs, buildShipBusyReply({ label: ship.label, elapsedMs: Date.now() - ship.since, last: ship.last }))
    return
  }
  if (running.size >= config.maxConcurrent) {
    await tell(project, threadTs, `Busy with ${running.size} other session(s). Try again when one finishes.`)
    return
  }

  const state = { child: null, queue: [], last: 'getting ready', since: Date.now(), projectId: project.id }
  running.set(threadTs, state)
  let claimed = false
  try {
    let session = store.get(threadTs)
    let firstCard = null
    // One line about cloud access, said after the card has been marked as started, when the
    // project has cloud access and it is not usable right now. Only ever set on the turn that
    // is a session's first, so a follow-up turn never repeats it.
    let cloudNote = ''
    if (session?.closed) {
      await tell(project, threadTs, ':lock: This thread is closed. Reply `reopen` to carry it on.')
      return
    }
    // Two projects cannot share a thread: running here would use the wrong project's profile,
    // permissions and repository. Asked through `resolveProject`, so a session stored before
    // projects existed is placed by its own identifier rather than by the channel it is read in.
    const owner = session ? threadProject(session, project) : project
    if (session && owner?.id !== project.id) {
      await tell(
        project,
        threadTs,
        owner
          ? `:warning: This thread belongs to project \`${owner.id}\`, not \`${project.id}\`. Nothing was run.`
          : ':warning: I cannot tell which project this thread belongs to, so nothing was run. Check projects.json.'
      )
      return
    }
    // An in-place project works in the owner's own checkout, so it takes one session at a time.
    // Asked on every turn rather than only when a session is created: a session whose first
    // turn never finished is still stored, and a reply to it would otherwise skip the check.
    const conflict = inPlaceConflict(store, project, threadTs, [...(claiming.get(project.id) ?? [])])
    if (conflict) {
      await tell(
        project,
        threadTs,
        `:no_entry: *${project.name}* works in its own checkout, so it takes one session at a time. ` +
          `*${conflict.identifier}* has it. Close that thread first, then come back to this one.`
      )
      return
    }
    // What this turn would create, once everything that can refuse for free has refused, and
    // null on a turn that already has a session. Nothing is on disk yet at this point.
    let creating = null
    if (!session) {
      // Claimed before the first await: two presses arriving in the same Slack round trip must
      // not both pass the check above. An early return below releases it in the finally.
      claim(project.id, threadTs)
      claimed = true

      const card = await ticketFromThread(project, threadTs)
      // A card made from a note: started like a ticket card, but it names no ticket, so its
      // session is one no tracker is ever asked about (`direct`), and its first turn is the
      // card the desk recorded, fenced as data.
      const note = card || direct ? null : await noteFromThread(project, threadTs)
      if (!card && !note && !direct) return // not a ticket thread, not a request: none of our business
      if (card && identifier && identifier !== card.identifier) return
      if (note && identifier && identifier !== note.identifier) return
      // One ticket, one thread. This thread has no session yet, so an open session under the
      // same ticket belongs to another thread: a second one would share its folder and branch,
      // and closing either would clear the other's files.
      const named = card?.identifier ?? note?.identifier ?? ''
      if (named && store.openIdentifiers().includes(named)) {
        await tell(project, threadTs, `:no_entry: \`${named}\` already has an open thread. Close that one first, or carry on in it.`)
        return
      }
      creating = { card, note, name: named || store.nextDirectIdentifier() }
    }

    // Cloud access, asked once, on the turn that will be the session's first — whether that
    // session is being created here, or was created as a fresh attempt by `failed` and is only
    // now being started, or belongs to a thread reopened before anything ran. It is asked only
    // for a project that has cloud access at all, and in the creation case before a folder, a
    // branch or a session exists, so a refusal leaves nothing behind.
    //
    // A project that cannot do its work without reading the live system is fail-closed —
    // nothing is started and the thread says what to type — because a session that spent its
    // turn discovering it had no credentials would report something misleading. Every other
    // project is fail-open, with one line saying so. Which way round is the project's own
    // setting; lib/cloud.mjs explains why both exist, and why the question is about the turn.
    if (cloudCheckDue(session)) {
      const ready = await cloudReadiness({ project, run })
      if (ready.refuse) {
        await tell(project, threadTs, ready.message)
        return
      }
      cloudNote = ready.message
    }

    if (creating) {
      const { card, note, name } = creating
      const plan = await prepareWorkspace(project, name)
      firstCard = card
      session = {
        identifier: name,
        sessionId: crypto.randomUUID(),
        projectId: project.id,
        channelId: project.channelId,
        dir: plan.dir,
        branch: plan.branch,
        mode: plan.mode,
        started: false,
        direct: !card,
        lastReport: '',
        // '' means this computer's default. `model <name>` in the thread changes it later.
        model,
        // '' means Claude's own default effort. `effort <level>` in the thread changes it later.
        effort,
      }
      if (plan.startSha) session.startSha = plan.startSha
      if (card?.id) session.issueId = card.id
      if (note) {
        session.note = { title: note.title, brief: note.brief, evidence: note.evidence, verified: note.verified }
        session.title = note.title
      }
      store.set(threadTs, session)
    }

    // Nothing has been refused and the session exists: now the card may say it has started.
    await onAccepted?.()
    if (cloudNote) await tell(project, threadTs, cloudNote)

    let next = { text, files }
    for (;;) {
      const fromSlack = await saveSlackFiles(session.identifier, next.files)
      if (fromSlack.skipped.length > 0) {
        await tell(project, threadTs, `:paperclip: Not passed on:\n${skippedNote(fromSlack.skipped)}`)
      }
      const slackPaths = fromSlack.saved.map((file) => file.path)

      let prompt
      if (session.started) {
        prompt = buildFollowUpPrompt(next.text || 'Please continue.', slackPaths)
        // The ticket is alive: testers write on it while the work goes on. Whatever was said on
        // it (or its subtasks) since the session last looked comes with the reply. A ticket that
        // cannot be read costs this news and nothing else; the mark only moves on a good read.
        if (!session.direct && session.issueId) {
          const readAt = new Date().toISOString()
          const news = await fetchTicketContext({
            project,
            identifier: session.identifier,
            issueId: session.issueId,
            apiKey: config.linearApiKey,
            jira,
            since: session.ticketReadAt ?? session.startedAt ?? null,
            want: ['comments', 'subtasks'],
          }).catch(() => null)
          if (news?.ok) {
            const text = buildTicketNews(news)
            if (text) prompt = `${text}\n\n${prompt}`
            session = { ...store.get(threadTs), ticketReadAt: readAt }
            store.set(threadTs, session)
          }
        }
      } else if (session.direct && session.note) {
        prompt = buildNotePrompt({ identifier: session.identifier, note: session.note, instruction: next.text, files: slackPaths })
      } else if (session.direct) {
        prompt = buildDirectPrompt({ instruction: next.text, files: slackPaths })
      } else {
        const ticket = await loadTicket(
          session.identifier,
          firstCard ?? (await ticketFromThread(project, threadTs)),
          project
        )
        // The ticket is where the requester is told what happened, so its id and its author
        // are kept on the session before the first turn runs.
        if (ticket.id && !session.issueId) session.issueId = ticket.id
        if (ticket.creator && !session.requester) session.requester = ticket.creator
        if (ticket.title && !session.title) session.title = ticket.title
        store.set(threadTs, session)
        const fromTicket = await saveTicketFiles(project, session.identifier, ticket.description)
        // What else is on the ticket: its comments, its subtasks and the ticket it belongs to.
        // `fetchTicketContext` never throws and says in `ok` whether it read anything, so a
        // tracker that is slow, refusing or not set up costs the session its context and
        // nothing else — the prompt builder renders nothing and the work starts as it always
        // did. The `.catch` is belt and braces for a fault in the reader itself.
        const startReadAt = new Date().toISOString()
        const context = await fetchTicketContext({
          project,
          identifier: session.identifier,
          issueId: session.issueId,
          apiKey: config.linearApiKey,
          jira,
        }).catch((error) => {
          console.error('ticket-desk: could not read what else is on the ticket:', error.message)
          return null
        })
        // What the next reply turn counts as new: everything written after this read.
        if (context?.ok) {
          session = { ...session, ticketReadAt: startReadAt }
          store.set(threadTs, session)
        }
        if (context && !context.ok && context.reason) {
          console.error(`ticket-desk: ${session.identifier} starts without its ticket context: ${context.reason}`)
        }
        prompt = buildStartPrompt({
          ticket,
          context,
          instruction: [
            next.text,
            slackPaths.length > 0 ? `Files attached in Slack:\n${slackPaths.join('\n')}` : '',
          ]
            .filter(Boolean)
            .join('\n\n'),
          files: fromTicket.saved.map((file) => file.path),
          skipped: fromTicket.skipped,
        })
        // A fresh attempt after QA failed the task: the ticket as it reads now, then what the
        // last attempt did and what has been said on the ticket since it closed.
        const handover = await qaFailed.handover(project, session)
        if (handover) prompt = `${prompt}\n\n${handover}`
        // The Slack app asks for no permission to read names, so the comment names nobody.
        // Said once per session: a first turn that was interrupted must not announce itself
        // again on the requester's ticket every time the thread is replied to.
        if (!session.startedNotified) {
          const told = await notifyRequester({
            apiKey: config.linearApiKey,
            jira,
            project,
            session,
            kind: 'started',
            details: {},
          })
          if (told) {
            session.startedNotified = true
            store.set(threadTs, session)
          }
        }
        // Linear shows the ticket as in progress, and the owner's own records hear of it.
        // Neither can stop the work: both report a miss and carry on.
        await control.syncStatus(project, session, 'started')
        await control.hook('session-started', {
          project: control.projectBrief(project),
          session: { identifier: session.identifier, branch: session.branch, direct: false },
        })
      }
      state.since = Date.now()
      const result = await runTurn(project, threadTs, session, prompt, state)
      if (state.queue.length === 0) {
        // The last word of this conversation for now: if the session says its work is ready
        // and the project has a ship step, the button goes under the report.
        await offerShip(project, threadTs, session, result).catch((error) => console.error('ticket-desk: could not offer the ship button:', error.message))
        break
      }
      const queued = state.queue.splice(0)
      next = {
        text: queued.map((item) => item.text).filter(Boolean).join('\n\n'),
        files: queued.flatMap((item) => item.files),
      }
    }
  } finally {
    running.delete(threadTs)
    if (claimed) unclaim(project.id, threadTs)
  }
}

/** Everything said in a thread, oldest first. */
async function threadMessages(project, threadTs) {
  const all = []
  let cursor = ''
  do {
    const page = await slack('conversations.replies', {
      channel: project.channelId,
      ts: threadTs,
      limit: 200,
      ...(cursor ? { cursor } : {}),
    })
    all.push(...(page.messages ?? []))
    cursor = page.response_metadata?.next_cursor ?? ''
  } while (cursor)
  return all
}

/** Which project a stored thread belongs to, or null when that cannot be established. */
const threadProject = (session, project) =>
  resolveProject(config.projects, { session, projectId: project.id })

/**
 * Ends a thread for good. The record comes first: what was asked, what was committed and the
 * whole conversation are written to the archive, and nothing is cleared if that fails. Then the
 * running turn is stopped, the session's terminal windows are shut, its workspace is given back
 * (a worktree unless work would be lost; an in-place checkout never), its saved attachments are
 * cleared, the requester is told on their ticket, and the thread is locked. Slack has no way to
 * archive a thread, so the archive file and the lock are the record.
 */
async function closeThread(project, threadTs) {
  const session = store.get(threadTs)
  if (!session) {
    // Never started: closing a ticket card is the same as dismissing it.
    const { messages } = await slack('conversations.replies', {
      channel: project.channelId,
      ts: threadTs,
      limit: 1,
      include_all_metadata: true,
    })
    const parent = messages?.[0]
    if (parent?.bot_id === botId && (parent.blocks ?? []).some((block) => block.type === 'actions')) {
      await settleCard(project, { message: parent }, ':lock: Closed without starting.')
      await tellRequesterNotPickedUp(project, parent)
      return void (await tell(project, threadTs, ':lock: Closed. Nothing had been started.'))
    }
    return void (await tell(project, threadTs, 'There is nothing to close in this thread.'))
  }
  if (session.closed) return void (await tell(project, threadTs, ':lock: Already closed.'))

  const owner = threadProject(session, project)
  if (!owner) {
    return void (await tell(
      project,
      threadTs,
      ':warning: I cannot tell which project this session belongs to, so I will not clear anything. Check projects.json.'
    ))
  }
  if (owner.id !== project.id) {
    return void (await tell(
      project,
      threadTs,
      `:warning: This session belongs to project \`${owner.id}\`. Close it in that project's channel.`
    ))
  }

  // From here the thread is being taken apart, and that takes several Slack calls. A reply
  // arriving in the middle would start a turn in a workspace about to be given back, and its
  // own store write would reopen the thread, so `converse` refuses a thread on this list.
  if (closing.has(threadTs)) {
    return void (await tell(project, threadTs, ':lock: Already closing. One moment.'))
  }
  closing.add(threadTs)
  try {
    await finishClose(project, owner, threadTs, session)
  } finally {
    closing.delete(threadTs)
  }
}

/** The second half of `close`: record first, then stop, release, tell and lock. */
async function finishClose(project, owner, threadTs, session, { handover = '', merged = '', work: knownWork = null } = {}) {
  const active = running.get(threadTs)
  if (active) {
    active.queue.length = 0
    active.child?.kill('SIGTERM')
    const deadline = Date.now() + CLOSE_WAIT_MS
    while (running.has(threadTs) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
    if (running.has(threadTs)) {
      return void (await tell(
        project,
        threadTs,
        ':warning: The running turn would not stop. Say `stop`, then `close` again.'
      ))
    }
  }

  const logFile = path.join(logDir, `${session.identifier}.log`)
  // The record is written before anything is cleared; if it cannot be, the close stops here
  // with the session untouched.
  let workspace = await releaseWorkspace(owner, session, { dryRun: true }).catch((error) => ({
    removed: false,
    reason: error.message,
  }))
  // After a merge the branch no longer differs from the base, so `wrap` reads the session's
  // commits before merging and hands them in.
  const work =
    knownWork ??
    (await sessionCommits(owner, session).catch((error) => ({
      commits: [],
      diffStat: `(could not read the work: ${error.message.split('\n')[0]})`,
    })))
  const closedAt = new Date().toISOString()
  const card = session.direct ? null : await ticketFromThread(owner, threadTs)
  const archive = writeArchive({
    dir: config.archiveDir,
    identifier: session.identifier,
    closedAt,
    logFile,
    text: buildArchive({
      session,
      card,
      closedAt,
      commits: work.commits,
      diffStat: work.diffStat,
      worktree: workspace,
      messages: await threadMessages(owner, threadTs),
      approverIds: config.projects.approversOf(owner, config.allowedUserIds),
      handover,
      merged,
    }),
  })
  await uploadToSlack({
    api: slack,
    channel: owner.channelId,
    threadTs,
    file: archive.file,
    title: `Record of ${session.identifier}`,
  }).catch((error) => console.error('ticket-desk: record not posted to Slack:', error.message))

  // Best effort on every platform: a window that cannot be found or shut must not stop the close.
  let windows = 0
  try {
    windows = closeSessionTerminals({ logFile, sessionId: session.sessionId })
  } catch (error) {
    console.error('ticket-desk: could not close terminal windows:', error.message)
  }
  if (workspace.removed) {
    workspace = await releaseWorkspace(owner, session).catch((error) => ({
      removed: false,
      reason: error.message,
    }))
  }
  fs.rmSync(attachDir(session.identifier), { recursive: true, force: true })
  store.set(threadTs, { ...store.get(threadTs), closed: true, closedAt, archive: archive.file })

  await notifyRequester({
    apiKey: config.linearApiKey,
    jira,
    project: owner,
    session,
    kind: 'closed',
    details: {
      commits: work.commits,
      branch: session.branch,
      lastReport: session.lastReport,
      mode: session.mode,
    },
  })
  await control.syncStatus(owner, session, 'completed')
  const hooked = await control.hook('session-closed', {
    project: control.projectBrief(owner),
    session: { identifier: session.identifier, branch: session.branch, direct: session.direct === true },
    commits: work.commits,
    record: archive.file,
    title: session.direct ? '' : (store.get(threadTs)?.title ?? ''),
    handover,
    merged,
  }, { timeoutMs: 180_000 })
  const hookLine = control.hookNote('session-closed', hooked)

  const { messages } = await slack('conversations.replies', {
    channel: owner.channelId,
    ts: threadTs,
    limit: 1,
  })
  const parent = messages?.[0]
  if (parent?.bot_id === botId) {
    await settleCard(owner, { message: parent }, `:lock: Closed ${closedAt.slice(0, 10)}.`).catch(() => {})
  }
  const workspaceLine =
    session.mode === 'workspace'
      ? workspace.removed
        ? `The ticket's folder is removed; branch \`${session.branch}\` and its commits are kept in each repository it touched.`
        : `The ticket's folder is kept at \`${session.dir}\` because ${workspace.reason}. Branch \`${session.branch}\` and its commits are in each repository it touched.`
      : session.mode === 'in-place'
      ? `The checkout at \`${session.dir}\` is left as it is; your commits on \`${session.branch}\` stay.`
      : workspace.removed
        ? `Worktree removed; branch \`${session.branch}\` and its commits are kept.`
        : `Worktree kept at \`${session.dir}\` because ${workspace.reason}.`
  await tell(
    owner,
    threadTs,
    [
      `:lock: *${session.identifier} closed.*`,
      `Terminal windows shut: ${windows}.`,
      workspaceLine,
      `Record saved: \`${archive.file}\` (also attached above).`,
      hookLine,
      merged ? merged : '',
      handover ? 'The handover is at the top of the record.' : '',
      'Reply `reopen` if you need it back.',
    ]
      .filter(Boolean)
      .join('\n')
  )
}

/** `model` in a thread: say which model the session is on, or change it from the next turn. */
async function setThreadModel(project, route) {
  const models = config.projects.models
  const offered = models.map((model) => `\`${model.key}\` (${model.label})`).join(' · ')
  const session = store.get(route.threadTs)
  if (!session || session.kind === 'plan') {
    return void (await tell(project, route.threadTs, 'There is no session in this thread to set a model for.'))
  }
  if (session.closed) return void (await tell(project, route.threadTs, ':lock: This thread is closed.'))
  if (route.modelKey === null) {
    return void (await tell(project, route.threadTs, `There is no model called \`${toSlackMrkdwn(route.unknown)}\`. Choose from: ${offered}`))
  }
  if (route.modelKey === '') {
    return void (await tell(project, route.threadTs, `This session is on ${modelLabel(session.model, models)}. To change it: \`model <name>\` with one of ${offered}`))
  }
  const model = models.find((entry) => entry.key === route.modelKey)
  if (!model) return
  // Merged into what is on file: a turn running now writes the session back when it ends.
  store.set(route.threadTs, { ...store.get(route.threadTs), model: model.id })
  const when = running.has(route.threadTs) ? 'from the next turn (the one running now finishes on its own model)' : 'from the next turn'
  await tell(project, route.threadTs, `:arrows_counterclockwise: ${modelLabel(model.id, models)} ${when}.`)
}

/** `effort` in a thread: say how hard the session is set to think, or change it from the next turn. */
async function setThreadEffort(project, route) {
  const offered = EFFORTS.map((effort) => `\`${effort.key}\``).join(' · ')
  const session = store.get(route.threadTs)
  if (!session || session.kind === 'plan') {
    return void (await tell(project, route.threadTs, 'There is no session in this thread to set an effort level for.'))
  }
  if (session.closed) return void (await tell(project, route.threadTs, ':lock: This thread is closed.'))
  if (route.effortKey === null) {
    return void (await tell(project, route.threadTs, `There is no effort level called \`${toSlackMrkdwn(route.unknown)}\`. Choose from: ${offered}`))
  }
  if (route.effortKey === '') {
    return void (await tell(project, route.threadTs, `This session is on ${effortLabel(session.effort || '')}. To change it: \`effort <level>\` with one of ${offered}`))
  }
  const effort = EFFORTS.find((entry) => entry.key === route.effortKey)
  if (!effort) return
  store.set(route.threadTs, { ...store.get(route.threadTs), effort: effort.level })
  const when = running.has(route.threadTs) ? 'from the next turn (the one running now finishes as it started)' : 'from the next turn'
  await tell(project, route.threadTs, `:arrows_counterclockwise: ${effort.label} ${when}.`)
}

/**
 * `wrap`: consolidate, then close. The session writes a handover in a turn that can change
 * nothing; the card then offers to merge its branch into the project's main branch; either
 * way the thread is closed with the handover at the top of its record and in the owner's hook.
 */
async function wrapThread(project, threadTs) {
  const session = store.get(threadTs)
  if (!session || session.kind === 'plan' || !session.started) {
    return void (await tell(project, threadTs, 'There is no session in this thread to wrap up.'))
  }
  if (session.closed) return void (await tell(project, threadTs, ':lock: Already closed.'))
  const owner = threadProject(session, project)
  if (!owner || owner.id !== project.id) {
    return void (await tell(project, threadTs, ':warning: This session belongs to another project. Wrap it up in that project’s channel.'))
  }
  if (running.has(threadTs)) {
    return void (await tell(project, threadTs, 'A turn is still running. Say `stop`, or wait for it, then `wrap` again.'))
  }
  if (closing.has(threadTs)) return void (await tell(project, threadTs, ':lock: Already wrapping up. One moment.'))

  // Held for the whole of the handover turn: a reply now would change the work under it.
  closing.add(threadTs)
  let handover
  let work
  let merge = null
  try {
    await tell(project, threadTs, ':memo: Writing the handover. Nothing is being changed.')
    const result = await runClaude({
      config,
      project: owner,
      cwd: fs.existsSync(session.dir) ? session.dir : owner.repoDir,
      sessionId: session.sessionId,
      resume: true,
      prompt: buildHandoverPrompt({ identifier: session.identifier }),
      planning: { settings: HANDOVER_SETTINGS, rules: HANDOVER_RULES },
    })
    if (!result.ok || !String(result.text).trim()) {
      return void (await tell(project, threadTs, `:warning: The handover could not be written: ${toSlackMrkdwn(String(result.text).slice(0, 300))}\nSay \`wrap\` to try again, or \`close\` to close without one.`))
    }
    handover = cutHandover(result.text)
    for (const chunk of chunkForSlack(toSlackMrkdwn(handover))) await tell(project, threadTs, chunk)

    work = await sessionCommits(owner, session).catch((error) => ({
      commits: [],
      diffStat: `(could not read the work: ${error.message.split('\n')[0]})`,
    }))
    if (owner.mode === 'workspace') {
      // Several repositories, each merged where it is reviewed: there is no one merge to offer.
      merge = { canMerge: false, reason: 'this project is several repositories, and each is merged on its own', commits: [] }
    } else if (session.mode !== 'in-place') {
      merge = await describeMerge({ cwd: owner.repoDir, branch: session.branch, baseBranch: owner.baseBranch, run }).catch((error) => ({
        canMerge: false,
        reason: error.message.replace(/^Refused: /, ''),
        commits: [],
      }))
    }
  } finally {
    closing.delete(threadTs)
  }

  const token = store.putPending(
    { kind: 'wrap', threadTs, projectId: owner.id, handover, work, branchSha: merge?.branchSha ?? null, baseSha: merge?.baseSha ?? null },
    Date.now()
  )
  const card = buildWrapCard({ project: owner, session, merge, value: token })
  await slack('chat.postMessage', { channel: owner.channelId, thread_ts: threadTs, text: card.text, blocks: card.blocks, unfurl_links: false })
}

/** A press on the wrap card: merge and close, close without merging, or leave the thread open. */
async function onWrapButton(project, route, payload) {
  const data = store.takePending(route.value, Date.now())
  const session = data?.threadTs ? store.get(data.threadTs) : null
  const stale = !data || data.kind !== 'wrap' || data.projectId !== project.id || !session || session.closed
  const settleNote = (note) => settleCard(project, payload, note).catch(() => {})
  if (stale) return void (await settleNote(':warning: This card is out of date or already used. Say `wrap` again.'))
  const threadTs = data.threadTs
  if (route.kind === 'wrap-cancel') {
    return void (await settleNote(`Cancelled by <@${payload.user.id}>. The thread is still open.`))
  }
  if (running.has(threadTs) || closing.has(threadTs)) {
    return void (await tell(project, threadTs, 'Something is still running in this thread. Say `wrap` again when it has finished.'))
  }

  closing.add(threadTs)
  try {
    let merged = ''
    if (route.kind === 'wrap-merge') {
      const result = await executeMerge({
        cwd: project.repoDir,
        branch: session.branch,
        baseBranch: project.baseBranch,
        expectedBranchSha: data.branchSha,
        expectedBaseSha: data.baseSha,
        run,
      })
      await tell(project, threadTs, result.text)
      if (!result.ok) {
        // Not closed: the work is unmerged, and that is something the owner decides about.
        return void (await settleNote('The merge was not done, so the thread is still open.'))
      }
      merged = result.summary
      await settleNote(`Merged and closed by <@${payload.user.id}>.`)
    } else {
      await settleNote(`Closed without merging by <@${payload.user.id}>.`)
    }
    await finishClose(project, project, threadTs, session, { handover: data.handover, merged, work: data.work })
  } finally {
    closing.delete(threadTs)
  }
}

/** Brings a closed thread back: a worktree is recreated from its branch, the session resumes. */
async function reopenThread(project, threadTs) {
  const session = store.get(threadTs)
  if (!session?.closed) return void (await tell(project, threadTs, 'This thread is not closed.'))
  const owner = threadProject(session, project)
  if (!owner || owner.id !== project.id) {
    return void (await tell(
      project,
      threadTs,
      ':warning: I cannot reopen this here: it belongs to another project.'
    ))
  }
  const conflict = inPlaceConflict(store, owner, threadTs, [...(claiming.get(owner.id) ?? [])])
  if (conflict) {
    return void (await tell(
      project,
      threadTs,
      `:no_entry: *${owner.name}* takes one session at a time, and *${conflict.identifier}* has it. Close that one first.`
    ))
  }
  // The attempt the session is really on, so a thread reopened after QA sent the task back once
  // gets its own folder and branch back rather than a fresh copy of the branch QA rejected.
  // `reopenedSession` then stores what was really prepared: lib/sessions.mjs says why the stored
  // folder and the folder on disk must not be allowed to disagree.
  const plan = await prepareWorkspace(owner, session.identifier, { attempt: reopenAttempt(session) })
  store.set(threadTs, reopenedSession(session, plan))
  await tell(project, threadTs, `:unlock: *${session.identifier}* is open again. Reply to carry on.`)
}

/** Opens the thread's session in a terminal window on this PC, to be driven by hand. */
async function openSessionTerminal(project, threadTs) {
  const session = store.get(threadTs)
  if (!session?.started) {
    return void (await tell(project, threadTs, 'There is no session in this thread yet.'))
  }
  if (session.closed) {
    return void (await tell(project, threadTs, ':lock: This thread is closed. Reply `reopen` first.'))
  }
  if (running.has(threadTs)) {
    return void (await tell(
      project,
      threadTs,
      'A turn is still running. Say `stop` first, or wait for it to finish.'
    ))
  }
  const opened = openWindow({
    title: `Session ${session.identifier}`,
    cwd: session.dir,
    command: [config.claudeBin, '--resume', session.sessionId],
  })
  if (!opened) {
    return void (await tell(
      project,
      threadTs,
      `:warning: This computer has no terminal window I can open. At the PC: \`cd ${session.dir} && ${config.claudeBin} --resume ${session.sessionId}\``
    ))
  }
  await tell(
    project,
    threadTs,
    `Opened *${session.identifier}* in a terminal on the PC (\`${session.dir}\`). It runs with your own permissions there, not the locked-down ones used from Slack, and it still carries this ticket's conversation — so read what it proposes before you agree to it. The desk's own tokens are kept out of that window.`
  )
}

/**
 * Says on the ticket itself that it was turned down. The requester cannot see this channel, so
 * without it a decision and a switched-off computer look exactly the same to them. The card's
 * own metadata carries the Linear issue id, which is all `notifyRequester` needs.
 */
async function tellRequesterNotPickedUp(project, message, identifier = '') {
  const issueId = message?.metadata?.event_payload?.id
  if (!issueId) return
  await notifyRequester({
    apiKey: config.linearApiKey,
    jira,
    project,
    session: { issueId, identifier: identifier || message?.metadata?.event_payload?.identifier },
    kind: 'dismissed',
    details: {},
  })
}

/** Replaces the card's buttons with a note, so a ticket is not started twice by accident. */
/* ------------------------------------------------------------------ shipping */

/**
 * Threads with a ship script running: what it is, since when, the last thing it printed, and
 * any message written in the thread meanwhile, held for the session until it has finished.
 */
const shipping = new Map()
/** The ship cards still showing buttons in each thread, so starting one can retire the rest. */
const openShipCards = new Map()

/** Takes the buttons off every other ship card in the thread and spends its token. */
async function retireShipCards(project, threadTs, keepTs, note) {
  const cards = openShipCards.get(threadTs) ?? []
  openShipCards.delete(threadTs)
  for (const card of cards) {
    if (card.ts === keepTs) continue
    store.takePending(card.token, Date.now())
    const blocks = card.blocks.filter((block) => block.type !== 'actions')
    blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: note }] })
    await slack('chat.update', { channel: project.channelId, ts: card.ts, text: card.text, blocks }).catch(() => {})
  }
}
/** How often, at most, the line showing a ship's progress is redrawn. */
const SHIP_PROGRESS_EVERY_MS = 4000

/** Only what identifies the work: a card is good for exactly these commits and no others. */
const shipKey = (targets) => targets.map((target) => `${target.name}@${target.sha}`).sort().join(' ')

/**
 * After a turn: when the project has a ship step, the session's verdict is "ready" and it has
 * commits, a card under the report names what a press would ship.
 */
async function offerShip(project, threadTs, session, result) {
  if (!project?.ship || !result?.ok || session?.kind === 'plan' || shipping.has(threadTs)) return
  if (!parseShipVerdict(result.text).ready) return
  const targets = await shipTargets(project, session)
  if (targets.length === 0) return false
  const token = store.putPending({ kind: 'ship', threadTs, projectId: project.id, key: shipKey(targets) }, Date.now())
  const card = buildShipCard({ project, session, targets, value: token })
  // Only the newest card in a thread is live: an older one names commits that were superseded.
  await retireShipCards(project, threadTs, null, ':no_entry_sign: Superseded by the newer card below.')
  const posted = await slack('chat.postMessage', { channel: project.channelId, thread_ts: threadTs, text: card.text, blocks: card.blocks, unfurl_links: false })
  if (posted?.ts) openShipCards.set(threadTs, [{ ts: posted.ts, token, text: card.text, blocks: card.blocks }])
  return Boolean(posted?.ts)
}

/**
 * `ship` in a thread: the card again, for when it was missed, scrolled away or never arrived.
 * Only on the session's own last verdict: the desk never decides work is ready by itself.
 */
async function offerShipAgain(project, threadTs) {
  const session = store.get(threadTs)
  if (!project?.ship) return void (await tell(project, threadTs, 'This project has no ship step.'))
  if (!session?.started) return void (await tell(project, threadTs, 'There is no session in this thread yet.'))
  if (session.closed) return void (await tell(project, threadTs, ':lock: This thread is closed.'))
  if (running.has(threadTs)) return void (await tell(project, threadTs, 'A turn is still running. Say `ship` again when it has reported.'))
  if (shipping.has(threadTs)) return void (await tell(project, threadTs, `${project.ship.label} is already running in this thread.`))
  if (session.shipReady !== true) {
    return void (await tell(project, threadTs, 'The last report did not say the work is ready to ship, so there is no card to offer. Reply to the session to carry on.'))
  }
  const offered = await offerShip(project, threadTs, session, { ok: true, text: 'Ship: ready' }).catch((error) => {
    console.error('ticket-desk: could not offer the ship button:', error.message)
    return null
  })
  if (offered === false) await tell(project, threadTs, 'There are no commits in this ticket to ship.')
  if (offered === null) await tell(project, threadTs, ':warning: The card could not be posted. The desk log on the PC says why.')
}

/** A press on the ship card. Everything that can refuse does so before the script is started. */
async function onShipButton(project, route, payload) {
  const settleNote = (note) => settleCard(project, payload, note).catch(() => {})
  // The value is the card's token, plus which way of shipping the button stands for. Only the
  // token ever reaches the store; a value that is neither is refused whole.
  const pressed = parseShipButtonValue(route.value)
  if (!pressed) return void (await settleNote(':warning: This card is out of date or already used. The next report that is ready brings a new one.'))
  const token = pressed.token
  const data = store.peekPending(token, Date.now())
  const session = data?.threadTs ? store.get(data.threadTs) : null
  if (!data || data.kind !== 'ship' || data.projectId !== project.id || !session || session.closed || !project.ship) {
    store.takePending(token, Date.now())
    return void (await settleNote(':warning: This card is out of date or already used. The next report that is ready brings a new one.'))
  }
  const threadTs = data.threadTs
  if (route.kind === 'ship-cancel') {
    store.takePending(token, Date.now())
    return void (await settleNote(':x: Not shipped.'))
  }
  const picked = shipVariant(project, pressed.variant)
  if (!picked.ok) {
    store.takePending(token, Date.now())
    return void (await settleNote(`:warning: Nothing was shipped: ${picked.reason}. The next report that is ready brings a new card.`))
  }
  const chosen = picked.variant
  // Left unspent, so the same card works once the turn has ended.
  if (running.has(threadTs) || closing.has(threadTs)) {
    return void (await tell(project, threadTs, 'A turn is still running in this thread. Press again when it has reported.'))
  }
  if (shipping.has(threadTs)) return
  const ship = { label: project.ship.label, since: Date.now(), last: 'starting', held: [] }
  shipping.set(threadTs, ship)
  let fedBack = false
  try {
    store.takePending(token, Date.now())
    // The label everyone sees for this run names the way of shipping, when there was a choice.
    const label = chosen ? `${project.ship.label} (${chosen.label})` : project.ship.label
    const targets = await shipTargets(project, session)
    if (targets.length === 0 || shipKey(targets) !== data.key) {
      return void (await settleNote(':warning: The work has changed since this card was made, so nothing was shipped. The next report that is ready brings a new one.'))
    }
    await settleNote(`:rocket: ${label} started by <@${payload.user?.id}>.`)
    await retireShipCards(project, threadTs, payload.message?.ts, `:no_entry_sign: Not needed: ${label} is already running.`)
    const logFile = path.join(logDir, `${session.identifier}.log`)
    const log = fs.createWriteStream(logFile, { flags: 'a', mode: 0o600 })
    log.write(`\n===== ${new Date().toISOString()} · ${label} =====\n${targets.map((target) => `${target.name} ${target.branch} ${target.sha}`).join('\n')}\n\n`)
    const status = await slack('chat.postMessage', { channel: project.channelId, thread_ts: threadTs, text: `:rocket: ${label}: starting…` })
    const since = Date.now()
    let lastUpdate = 0
    let lastLine = 'starting'
    const heartbeat = startShipHeartbeat({
      label,
      everyMs: project.ship.heartbeatMinutes * 60_000,
      since,
      last: () => lastLine,
      say: (text) => tell(project, threadTs, text),
    })
    const result = await runShipScript({
      file: project.ship.script,
      uid: typeof process.getuid === 'function' ? process.getuid() : -1,
      timeoutMs: project.ship.timeoutMinutes * 60_000,
      // Invariant 5: the desk's own secrets are blanked for everything it starts.
      env: withoutSecrets(process.env),
      payload: {
        project: { id: project.id, name: project.name, baseBranch: project.baseBranch },
        ticket: { identifier: session.identifier, issueId: session.issueId ?? null },
        variant: chosen ? chosen.id : null,
        targets: targets.map(({ name, repoDir, branch, base, sha, shipped }) => ({ name, repoDir, branch, base, sha, ...(shipped ? { shipped } : {}) })),
      },
      onLine: (line) => {
        log.write(`${line}\n`)
        lastLine = line.trim()
        ship.last = lastLine
        if (Date.now() - lastUpdate < SHIP_PROGRESS_EVERY_MS) return
        lastUpdate = Date.now()
        slack('chat.update', { channel: project.channelId, ts: status.ts, text: `:rocket: ${label} · ${minutes(Date.now() - since)} · ${toSlackMrkdwn(line.slice(0, 300))}` }).catch(() => {})
      },
    }).finally(() => heartbeat.stop())
    const { output, note } = splitTicketNote(result.output)
    log.write(`\n----- ${label}: ${result.ok ? 'ok' : result.timedOut ? 'timed out' : `failed (${result.code ?? 'did not run'})`} -----\n`)
    log.end()
    const outcome = result.ok ? ':white_check_mark: finished' : result.timedOut ? `:warning: stopped after ${project.ship.timeoutMinutes} minutes` : ':warning: failed'
    await slack('chat.update', { channel: project.channelId, ts: status.ts, text: `:rocket: ${label} ${outcome} · ${minutes(Date.now() - since)}` }).catch(() => {})
    const shown = output.length > 2600 ? `…\n${output.slice(-2600)}` : output
    const FENCE = '`'.repeat(3)
    if (shown) await tell(project, threadTs, `${FENCE}\n${shown.split(FENCE).join("'''")}\n${FENCE}`)

    ship.ok = result.ok
    if (result.ok) {
      // What is now shipped, per repository, at the tip the script left (it may have added a
      // generated commit). Later cards count only work after this.
      const now = await shipTargets(project, { ...session, shipped: undefined }).catch(() => targets)
      const shipped = { ...(store.get(threadTs)?.shipped ?? {}) }
      for (const target of now) shipped[target.name] = target.sha
      store.set(threadTs, { ...store.get(threadTs), shipRound: 0, shippedAt: new Date().toISOString(), shipped })
      await afterShipped(project, threadTs, session, note)
      return
    }
    const round = (Number(store.get(threadTs)?.shipRound) || 0) + 1
    const whose = shipFailureKind(result)
    if (whose === 'script') {
      return void (await tell(project, threadTs, `:no_entry: ${label} did not run: ${toSlackMrkdwn(result.output)}. That is the script itself, not the work, so it has not gone back to the session.`))
    }
    if (whose === 'owner') {
      return void (await tell(project, threadTs, `:no_entry: ${label} refused before changing anything, for a reason that is yours to deal with (above). It has not gone back to the session.`))
    }
    if (round > project.ship.feedbackRounds) {
      return void (await tell(project, threadTs, `That is ${round - 1} failed attempt${round === 2 ? '' : 's'} sent back already, so this one stays with you. Reply here to tell the session what to do.`))
    }
    store.set(threadTs, { ...store.get(threadTs), shipRound: round })
    await tell(project, threadTs, `:arrows_counterclockwise: Passing the failure back to the session (attempt ${round} of ${project.ship.feedbackRounds}).`)
    // Released first: the turn this starts may end in a new card, and a press on it must work.
    // Whatever was said in the thread meanwhile goes with it, after the failure.
    shipping.delete(threadTs)
    fedBack = true
    const said = ship.held.map((item) => item.text).filter(Boolean)
    const failure = buildShipFailureText({ label, output, round, rounds: project.ship.feedbackRounds })
    await converse(project, threadTs, {
      text: said.length > 0 ? `${failure}\n\nWhile it ran, the approver also said:\n\n${said.join('\n\n')}` : failure,
      files: ship.held.flatMap((item) => item.files),
    })
  } catch (error) {
    await tell(project, threadTs, `:warning: ${project.ship.label} could not be carried out: ${toSlackMrkdwn(error.message.split('\n')[0])}`).catch(() => {})
  } finally {
    shipping.delete(threadTs)
    // Anything said while it ran, and not already sent with a failure, now reaches the session.
    if (!fedBack && ship.held.length > 0) {
      const held = ship.held.splice(0)
      await converse(project, threadTs, {
        text: buildHeldMessage({ label: ship.label, ok: ship.ok === true, said: held.map((item) => item.text).filter(Boolean) }),
        files: held.flatMap((item) => item.files),
      }).catch((error) => console.error('ticket-desk: could not pass on a held message:', error.message))
    }
  }
}

/**
 * What follows a ship that went through, on the ticket itself: the script's own note, if it
 * wrote one, and a move to the status the project names. Both are courtesies and neither fails
 * the ship. Only for a project whose tickets live in Jira, for now.
 */
async function afterShipped(project, threadTs, session, note) {
  if (project.intake?.kind !== 'jira' || !jira || !session.issueId || session.direct) return
  const said = []
  if (note) {
    try {
      await commentOnJiraIssue(jira, { issueId: session.issueId, body: note })
      said.push('the note is on the ticket')
    } catch (error) {
      said.push(`the note could not be posted (${error.message})`)
    }
  }
  if (project.ship.shippedStatus) {
    try {
      const moved = await moveJiraIssue(jira, { issueId: session.issueId, statusName: project.ship.shippedStatus })
      said.push(moved.moved ? `the ticket is now ${moved.to}` : `the ticket was not moved: ${moved.reason}`)
    } catch (error) {
      said.push(`the ticket could not be moved (${error.message})`)
    }
  }
  if (said.length > 0) await tell(project, threadTs, `${session.identifier}: ${toSlackMrkdwn(said.join('; '))}.`)
}

async function settleCard(project, payload, note) {
  const blocks = (payload.message?.blocks ?? []).filter((block) => block.type !== 'actions')
  blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: note }] })
  await slack('chat.update', {
    channel: project.channelId,
    ts: payload.message.ts,
    text: payload.message.text ?? 'Ticket',
    blocks,
  })
}

/** One sentence per way a `link` can be refused, with nothing in it that names anything else. */
const LINK_REFUSAL_TEXT = {
  'unknown-project': 'this desk has no project with that name. Run `ticket-desk doctor` on the PC to see the ones it serves.',
  'channel-taken': 'another project is already using this channel.',
  'bad-channel': 'that is not a channel this desk can use.',
  'no-file': 'this desk has no list of projects to change.',
  unreadable: 'the list of projects on the PC could not be read. The reason is in the desk log there.',
  default: 'the desk could not do that. The reason is in its log on the PC.',
}

/** Reads projects.json again, so a new or newly linked project is served. */
async function reloadProjects() {
  // Intake reads the registry each round, so it follows this without being restarted.
  config.projects = loadProjects({ file: config.projectsFile, profileNames: DEFAULT_PROFILE_NAMES })
}

const isRunning = (projectId) => [...running.values()].some((state) => state.projectId === projectId)

/** The desk's own commands. Everything it touches is handed in here, once. */
const control = createControl({
  config,
  store,
  slack,
  jira,
  post,
  // Invariant 5: whatever the desk starts gets its secrets blanked, git and gh included.
  run: (file, args, options = {}) => run(file, args, { ...options, env: options.env ?? withoutSecrets(process.env) }),
  linear: { findTeam, findProject, createProject, createIssue, setIssueState, fetchIssueMeta },
  fetchTicket,
  // Invariant 12: a planning session reads and proposes. It gets its own permissions and rules.
  runPlanning: ({ project, sessionId, resume, prompt, addDirs, onChild }) =>
    runClaude({
      config,
      project,
      cwd: project.repoDir,
      sessionId,
      resume,
      prompt,
      addDirs,
      onChild,
      planning: { settings: PLANNING_SETTINGS, rules: PLANNING_RULES },
    }),
  saveFiles: (identifier, files) => saveSlackFiles(identifier, files),
  attachDirOf: (identifier) => attachDir(identifier),
  reloadProjects,
  addProject: ({ project }) => addProject({ file: config.projectsFile, project, profileNames: DEFAULT_PROFILE_NAMES }),
  linkDesk: ({ channelId }) => linkDesk({ file: config.projectsFile, channelId, profileNames: DEFAULT_PROFILE_NAMES }),
  isRunning,
  hookEnv: () => withoutSecrets(process.env),
})

/**
 * `failed`: QA has failed a task. Everything it touches is already here — the close path, the
 * ticket courtesies, the workspace and the session store — so it is handed those rather than
 * reaching for them itself, and the whole flow is tested without Slack or a tracker.
 */
const qaFailed = createQaFailed({
  config,
  store,
  jira,
  say: (project, threadTs, text) => tell(project, threadTs, text),
  postCard: (project, threadTs, card) =>
    slack('chat.postMessage', { channel: project.channelId, thread_ts: threadTs, text: card.text, blocks: card.blocks, unfurl_links: false }),
  settleCard: (project, message, note) => settleCard(project, { message }, note),
  closeThread,
  syncStatus: (project, session, to) => control.syncStatus(project, session, to),
  comment: ({ project, session, reason }) =>
    notifyRequester({ apiKey: config.linearApiKey, jira, project, session, kind: 'qa-failed', details: { reason } }),
  readCommits: (project, session) => sessionCommits(project, session),
  prepareWorkspace: (project, identifier, options) => prepareWorkspace(project, identifier, options),
  threadProject,
  inPlaceConflict: (project, threadTs) => inPlaceConflict(store, project, threadTs, [...(claiming.get(project.id) ?? [])]),
  isRunning: (threadTs) => running.has(threadTs),
  isClosing: (threadTs) => closing.has(threadTs),
  // The fresh attempt runs like any other first turn: the ticket is read again, and the
  // handover below is added to the prompt.
  startSession: (project, threadTs) => converse(project, threadTs, {}),
  fetchTicketContext,
  hook: (event, payload) => control.hook(event, payload),
  hookNote: (event, result) => control.hookNote(event, result),
})

/**
 * Notes: a typed note becomes task cards, read by the model on this PC. Null when notes are off,
 * and then the router never asks for it. Carding posts cards and nothing else.
 */
const notes = config.notes
  ? createNotes({
      settings: config.notes,
      store,
      say: (project, threadTs, text) => tell(project, threadTs, text),
      postCard: (project, card) =>
        slack('chat.postMessage', {
          channel: project.channelId,
          text: card.text,
          blocks: withPickers(card.blocks),
          metadata: card.metadata,
          unfurl_links: false,
        }),
    })
  : null

/**
 * Gives a project the channel a `link` request was posted in, then reads the registry again so
 * the channel works straight away. Other edits to projects.json need a restart.
 */
async function linkChannel({ projectId, channelId, threadTs }) {
  let project
  let movedFrom = null
  try {
    ;({ project, movedFrom } = linkProject({ file: config.projectsFile, projectId, channelId }))
  } catch (error) {
    // A fixed sentence per class, never the thrown message: this channel belongs to no project,
    // so anyone may be in it, and the detail names other projects, their channels and a path on
    // this computer. The whole of it goes to the log here instead.
    console.error('ticket-desk: link refused:', error.message)
    await post(channelId, threadTs, `:warning: ${LINK_REFUSAL_TEXT[error.reason] ?? LINK_REFUSAL_TEXT.default}`)
    return
  }
  try {
    await reloadProjects()
  } catch (error) {
    await post(
      channelId,
      threadTs,
      `:warning: \`${projectId}\` now has this channel in projects.json, but the desk could not read the file back (${error.message}). Restart it before using this channel.`
    )
    return
  }
  const intake =
    project.intake.kind === 'poll'
      ? 'New tickets in its Linear project will appear here.'
      : project.intake.kind === 'webhook'
        ? 'Tickets for it will appear here.'
        : project.intake.kind === 'jira'
          ? `Jira tickets in ${project.intake.projectKey} labelled ${project.intake.label} will appear here.`
          : 'It has no ticket intake, so start work by posting here.'
  const moved =
    movedFrom && movedFrom !== channelId ? ' It has been moved here from the channel it was using before.' : ''
  await post(
    channelId,
    threadTs,
    `:link: This channel now serves *${project.name}* (\`${project.id}\`).${moved} ${intake}`
  )
}

async function onInteraction(payload) {
  const route = routeInteraction(config, payload)
  if (route.kind === 'ignore') return
  // The desk's own buttons belong to no project.
  if (route.kind === 'denied-desk') {
    console.warn(`ticket-desk: refused desk button press from ${route.userId}`)
    return void (await slack('chat.postEphemeral', {
      channel: route.channelId,
      user: route.userId,
      text: 'Only an owner of this desk can do that.',
    }).catch(() => {}))
  }
  if (route.kind === 'new-project-confirm') return void (await control.newProjectConfirm(route, payload))
  if (route.kind === 'new-project-cancel') return void (await control.newProjectCancel(route, payload))

  const project = config.projects.byId(route.projectId)
  if (!project) return
  if (route.kind === 'git-confirm') return void (await control.gitConfirm(project, route, payload))
  if (route.kind === 'git-cancel') return void (await control.gitCancel(project, route, payload))
  if (route.kind === 'plan-approve') return void (await control.planApprove(project, route, payload))
  if (route.kind === 'plan-cancel') return void (await control.planCancel(project, route, payload))
  if (route.kind === 'wrap-merge' || route.kind === 'wrap-skip' || route.kind === 'wrap-cancel') {
    return void (await onWrapButton(project, route, payload))
  }
  if (route.kind === 'ship-go' || route.kind === 'ship-cancel') return void (await onShipButton(project, route, payload))
  if (route.kind === 'retry-start') return void (await qaFailed.retryStart(project, route, payload))

  if (route.kind === 'denied') {
    console.warn(`ticket-desk: refused button press from ${route.userId} in ${route.channelId}`)
    if (route.channelId && route.userId) {
      await slack('chat.postEphemeral', {
        channel: route.channelId,
        user: route.userId,
        text: `Only an approver of ${project.name} can start or dismiss work from here.`,
      }).catch(() => {})
    }
    return
  }
  if (route.kind === 'promote') {
    // GitHub does the deploy; this PC only asks for it, pinned to the commit on the card.
    const { file, args } = buildPromoteCommand(route)
    await run(file, args, { cwd: project.repoDir })
    const verb = route.rollback ? 'Rollback' : 'Prod deploy'
    await settleCard(
      project,
      payload,
      `${verb} of \`${route.sha.slice(0, 7)}\` requested by <@${payload.user.id}>.`
    )
    await tell(project, route.threadTs, `${verb} started on GitHub. The result will be posted here in a few minutes.`)
    return
  }
  if (route.kind === 'dismiss') {
    await settleCard(project, payload, `Dismissed by <@${payload.user.id}>.`)
    // Nothing will read these now, and only `close` ever cleared any before.
    fs.rmSync(attachDir(route.identifier), { recursive: true, force: true })
    await tellRequesterNotPickedUp(project, payload.message, route.identifier)
    return
  }
  if (route.kind === 'note-dismiss') {
    // A note card names no ticket and no requester: dismissing it tells nobody anything.
    await settleCard(project, payload, `Dismissed by <@${payload.user.id}>.`)
    return
  }
  if (route.kind === 'note-start') {
    // A card whose record this computer no longer holds (the desk keeps the newest notes only),
    // or one made for another project, would otherwise be a press that does nothing.
    if (store.getNote(route.identifier)?.projectId !== project.id) {
      await settleCard(project, payload, ':warning: This card is out of date, so nothing was started. Post the note again to card it afresh.')
      return
    }
    // The same path every Start takes. `converse` reads the task from this computer's own
    // record of the card, and settles the card only once it has accepted the request.
    const model = chosenModel(payload, config.projects.models)
    const effort = chosenEffort(payload)
    await converse(project, route.threadTs, {
      identifier: route.identifier,
      model: model.id,
      effort: effort.level,
      onAccepted: () =>
        settleCard(
          project,
          payload,
          `Started by <@${payload.user.id}> on ${modelLabel(model.id, config.projects.models)}, ${effortLabel(effort.level)}. Reply in this thread to talk to the session.`
        ),
    })
    return
  }
  if (route.kind === 'start') {
    // The card is settled by `converse`, once it has accepted the request: a card that says
    // "Started by" when the desk refused to start anything would be a lie on the record.
    // Looked up in the desk's own list: the id given to Claude never comes from Slack.
    const model = chosenModel(payload, config.projects.models)
    const effort = chosenEffort(payload)
    await converse(project, route.threadTs, {
      identifier: route.identifier,
      model: model.id,
      effort: effort.level,
      onAccepted: () =>
        settleCard(
          project,
          payload,
          `Started by <@${payload.user.id}> on ${modelLabel(model.id, config.projects.models)}, ${effortLabel(effort.level)}. Reply in this thread to talk to the session.`
        ),
    })
  }
}

async function onMessage(event) {
  const route = routeMessage(config, event, { botId })
  if (route.kind === 'ignore') return
  if (route.kind === 'link') return void (await linkChannel(route))
  if (route.kind === 'link-desk') {
    return void (await control.linkControl(route, (reason) => LINK_REFUSAL_TEXT[reason] ?? LINK_REFUSAL_TEXT.default))
  }
  if (route.kind === 'desk-projects') return void (await control.deskProjects(route))
  if (route.kind === 'desk-help') return void (await control.deskHelp(route))
  if (route.kind === 'desk-unknown') return void (await control.deskUnknown(route))
  if (route.kind === 'new-project') return void (await control.newProject(route))

  const project = config.projects.byId(route.projectId)
  if (!project) return
  if (route.kind === 'git-read') return void (await control.gitRead(project, route))
  if (route.kind === 'git-ask') return void (await control.gitAsk(project, route))
  if (route.kind === 'card-request') return void (await control.cardRequest(project, route))
  if (route.kind === 'plan') return void (await control.plan(project, route))
  if (route.kind === 'note') return void (await notes.fromSlack(project, route))

  // A planning thread is not a work session: nothing typed in it may start one. `close` ends
  // it; anything else revises the proposal.
  // (A `card` event is this app's own post arriving back; it is never a reply to act on.)
  if (route.kind !== 'card' && store.get(route.threadTs)?.kind === 'plan') {
    if (route.kind === 'chat' || route.kind === 'close' || route.kind === 'stop') {
      return void (await control.planReply(project, route.threadTs, {
        text: route.text ?? '',
        files: route.files ?? [],
        command: route.kind === 'chat' ? '' : route.kind,
      }))
    }
    return void (await tell(project, route.threadTs, 'This is a planning thread: reply to change the list, press a button on it, or say `close`.'))
  }

  if (route.kind === 'card') {
    await addModelPickerTo(project, route.threadTs).catch((error) =>
      console.error('ticket-desk: could not add the model menu:', error.message)
    )
    return void (await mirrorCard(project, route.threadTs))
  }
  if (route.kind === 'link-taken') {
    return void (await tell(
      project,
      route.threadTs,
      route.wanted === project.id
        ? `:link: This channel already serves *${project.name}* (\`${project.id}\`). Nothing to do.`
        : `:link: This channel serves *${project.name}* (\`${project.id}\`). To give \`${route.wanted}\` a channel, post \`link ${route.wanted}\` in a channel no project is using yet.`
    ))
  }
  if (route.kind === 'desk-status') {
    const here = [...running.entries()]
      .filter(([, state]) => state.projectId === project.id)
      .map(([threadTs]) => store.get(threadTs)?.identifier ?? 'starting')
    const elsewhere = running.size - here.length
    const text = [
      ':large_green_circle: The PC is on.',
      here.length > 0 ? `Running in ${project.name}: ${here.join(', ')}.` : `Nothing running in ${project.name}.`,
      elsewhere > 0 ? `${elsewhere} session(s) running in other projects.` : '',
    ]
      .filter(Boolean)
      .join(' ')
    return void (await tell(project, route.threadTs, text))
  }
  if (route.kind === 'terminal') return void (await openSessionTerminal(project, route.threadTs))
  if (route.kind === 'close') return void (await closeThread(project, route.threadTs))
  if (route.kind === 'wrap') return void (await wrapThread(project, route.threadTs))
  if (route.kind === 'failed') return void (await qaFailed.failed(project, route))
  if (route.kind === 'model') return void (await setThreadModel(project, route))
  if (route.kind === 'effort') return void (await setThreadEffort(project, route))
  if (route.kind === 'reopen') return void (await reopenThread(project, route.threadTs))
  if (route.kind === 'ship-offer') return void (await offerShipAgain(project, route.threadTs))
  const active = running.get(route.threadTs)
  if (route.kind === 'stop') {
    if (!active?.child) return void (await tell(project, route.threadTs, 'Nothing is running in this thread.'))
    active.queue.length = 0
    active.child.kill('SIGTERM')
    return
  }
  if (route.kind === 'status') {
    const text = active
      ? `Running for ${minutes(Date.now() - active.since)}. Last thing: ${toSlackMrkdwn(active.last)}`
      : 'Nothing is running in this thread.'
    return void (await tell(project, route.threadTs, text))
  }
  // The owner speaking in the thread starts the count of failed ships sent back from nothing.
  const spoken = store.get(route.threadTs)
  if (spoken?.shipRound) store.set(route.threadTs, { ...spoken, shipRound: 0 })
  await converse(project, route.threadTs, {
    text: route.text,
    files: route.files,
    direct: route.kind === 'direct',
  })
}

async function onEnvelope(envelope) {
  try {
    if (envelope.type === 'interactive') await onInteraction(envelope.payload)
    else if (envelope.type === 'events_api') await onMessage(envelope.payload.event)
  } catch (error) {
    console.error('ticket-desk:', error)
    const channelId = envelope.payload?.channel?.id ?? envelope.payload?.event?.channel
    const threadTs =
      envelope.payload?.message?.ts ??
      envelope.payload?.event?.thread_ts ??
      envelope.payload?.event?.ts ??
      undefined
    // Only ever answered in a channel a project owns: nowhere else is this desk's business.
    const ours = config.projects.byChannel(channelId) || channelId === config.projects.desk?.controlChannelId
    if (channelId && threadTs && ours) {
      await post(channelId, threadTs, `:warning: That failed on the PC: ${error.message}`).catch(() => {})
    }
  }
}

/**
 * Posts one poll-intake card into its project's channel. The project is looked up again at
 * posting time, so a channel linked while the desk is running is used immediately.
 */
const postCardFor = (project) => async (card) => {
  const current = config.projects.byId(project.id) ?? project
  if (!current.channelId) {
    throw new Error(
      `project ${current.id} has no Slack channel yet — post "link ${current.id}" in the channel it should use`
    )
  }
  await slack('chat.postMessage', {
    channel: current.channelId,
    text: card.text,
    blocks: withPickers(card.blocks),
    metadata: card.metadata,
    unfurl_links: false,
  })
}

/** One plain line in a project's channel: how many tickets a capped round left waiting. */
const postNoteFor = (project) => async (text) => {
  const current = config.projects.byId(project.id) ?? project
  if (!current.channelId) return
  await post(current.channelId, undefined, text)
}

/** Started once at boot. */
function beginIntake() {
  // A function, not a list: the registry is read again on `link` and `new project`.
  const projects = () => config.projects.all
  const fromLinear = startIntake({ projects, apiKey: config.linearApiKey, store, postCardFor, postNoteFor, pollSeconds: config.pollSeconds })
  const fromJira = startJiraIntake({ projects, auth: jira, store, postCardFor, postNoteFor, pollSeconds: config.pollSeconds })
  // The notes folder, when one is set: a file dropped in a project's folder is read as a note.
  const fromFolder =
    notes && config.notes.folder
      ? startNotesFolder({
          folder: config.notes.folder,
          projects,
          // A file is read in bytes; a note is limited in characters. Four bytes is the most
          // one character takes, so nothing a note may hold is refused for its size.
          maxBytes: config.notes.maxChars * 4,
          pollSeconds: config.notes.pollSeconds,
          cardNote: (project, note) => notes.fromFile(config.projects.byId(project.id) ?? project, note),
        })
      : null
  return {
    ready: Promise.all([fromLinear.ready, fromJira.ready, fromFolder?.ready]).then(() => undefined),
    stop() {
      fromLinear.stop()
      fromJira.stop()
      fromFolder?.stop()
    },
  }
}

const identity = await slack('auth.test')
botId = identity.bot_id
const served = config.projects.all
  .map((project) => `${project.id} -> ${project.channelId ?? 'not linked'}`)
  .join(', ')
console.info(
  `ticket-desk: signed in as ${identity.user}; serving ${config.projects.all.length} project(s): ${served}`
)
for (const project of config.projects.unlinked()) {
  console.warn(
    `ticket-desk: project ${project.id} has no channel — post "link ${project.id}" in the channel it should use`
  )
}
if (platform === 'unsupported') {
  console.warn('ticket-desk: this computer is not one the desk can open a terminal window on')
}

// What `doctor` reads to answer "is the desk actually running?". Without it every check can
// pass on a computer where nothing is listening, which is the one answer a health check must
// never give. Removed again on the way out, so a stale file cannot claim a desk that is gone.
const markerFile = path.join(config.stateDir, 'daemon.json')
fs.writeFileSync(
  markerFile,
  `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }, null, 2)}\n`,
  { mode: 0o600 }
)

const socket = openSocket({ appToken: config.appToken, onEnvelope })
// Cards that arrived in any linked channel while this PC was off still get their files.
for (const project of config.projects.all) {
  if (!project.channelId) continue
  mirrorMissedCards(project).catch((error) =>
    console.error(`ticket-desk: catch-up failed for ${project.id}:`, error.message)
  )
}

sweepAttachments()

intake = beginIntake()

const heartbeat = config.heartbeatUrl
  ? startHeartbeat({
      url: config.heartbeatUrl,
      secret: config.heartbeatSecret,
      intervalMs: config.heartbeatSeconds * 1000,
    })
  : null
if (!heartbeat) {
  console.warn('ticket-desk: no heartbeat configured — tickets cannot warn that this PC is off')
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    socket.stop()
    intake?.stop()
    heartbeat?.stop()
    for (const { child } of running.values()) child?.kill('SIGTERM')
    control.stopAllPlanning()
    fs.rmSync(markerFile, { force: true })
    process.exit(0)
  })
}
