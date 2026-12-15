import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

const META = '#meta'
const MIRRORED_KEPT = 200
const SEEN_KEPT = 500
const PENDING_KEPT = 50
const PENDING_TTL_MS = 60 * 60_000
/** Note cards waiting to be started. Past this, the oldest card answers that it is out of date. */
const NOTES_KEPT = 200
const TOKEN = /^[0-9a-f]{32}$/

function projectKey(projectId) {
  if (typeof projectId !== 'string' || projectId.trim() === '' || projectId.startsWith('#')) {
    throw new Error('ticket-desk: an intake cursor needs the id of a project')
  }
  return projectId
}

/**
 * Remembers, across restarts: which Slack thread belongs to which Claude session, how many
 * sessions Leon has started straight from Slack, which ticket cards already had their files
 * copied into their thread, and how far each project's Linear intake has read.
 *
 * A session is whatever the daemon stores under its thread: its identifier, session id,
 * project, channel, workspace mode, start commit, last report, ticket and requester.
 */
export function openStore(stateDir) {
  const file = path.join(stateDir, 'sessions.json')
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  let sessions = {}
  try {
    sessions = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error(`ticket-desk: unreadable state file ${file}`)
  }
  const meta = () => (sessions[META] ??= { directCount: 0, mirrored: [] })

  const save = () => {
    const tmp = `${file}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(sessions, null, 2), { mode: 0o600 })
    fs.renameSync(tmp, file)
  }

  return {
    get: (threadTs) => (String(threadTs).startsWith('#') ? null : (sessions[threadTs] ?? null)),
    set(threadTs, session) {
      if (String(threadTs).startsWith('#')) throw new Error('ticket-desk: reserved state key')
      sessions[threadTs] = session
      save()
    },
    /** SLACK-1, SLACK-2, …: the worktree and branch name for a session Leon starts himself. */
    nextDirectIdentifier() {
      meta().directCount += 1
      save()
      return `SLACK-${meta().directCount}`
    },
    /** NOTE-1, NOTE-2, …: one per task card made from a note, and the name its session gets. */
    nextNoteIdentifier() {
      meta().noteCount = (Number(meta().noteCount) || 0) + 1
      save()
      return `NOTE-${meta().noteCount}`
    },
    /**
     * What a note card stands for, kept on this computer. A Start press carries only the card's
     * identifier, so what a session is given is what the desk stored, never what a message says.
     */
    putNote(identifier, record) {
      const all = Object.entries((meta().notes ??= {})).filter(([key]) => key !== identifier)
      all.push([identifier, { ...record }])
      meta().notes = Object.fromEntries(all.slice(-NOTES_KEPT))
      save()
    },
    getNote(identifier) {
      const held = meta().notes
      if (!held || typeof identifier !== 'string' || !Object.hasOwn(held, identifier)) return null
      return { ...held[identifier] }
    },
    isMirrored: (threadTs) => meta().mirrored.includes(threadTs),
    markMirrored(threadTs) {
      if (meta().mirrored.includes(threadTs)) return
      meta().mirrored = [...meta().mirrored, threadTs].slice(-MIRRORED_KEPT)
      save()
    },
    /** How far this project's Linear intake has read. A copy: the stored value is ours. */
    getIntake(projectId) {
      const intake = (meta().intake ??= {})[projectKey(projectId)]
      return { cursor: intake?.cursor ?? null, seen: [...(intake?.seen ?? [])] }
    },
    setIntake(projectId, { cursor = null, seen = [] } = {}) {
      const key = projectKey(projectId)
      if (!Array.isArray(seen)) throw new Error('ticket-desk: intake seen must be an array of ids')
      const all = (meta().intake ??= {})
      all[key] = { cursor, seen: [...seen].slice(-SEEN_KEPT) }
      save()
    },
    /** A ticket the desk created itself: intake must not post a card for it. */
    markSeen(projectId, issueId) {
      const key = projectKey(projectId)
      const all = (meta().intake ??= {})
      const current = all[key] ?? { cursor: null, seen: [] }
      if (current.seen.includes(issueId)) return
      all[key] = { cursor: current.cursor, seen: [...current.seen, issueId].slice(-SEEN_KEPT) }
      save()
    },
    /**
     * Holds what a confirm button stands for (a plan, a new project) and answers a random token
     * to put on the button. The button carries only the token, so what gets done is what this
     * computer stored, never what a message claims.
     */
    putPending(data, now) {
      const token = crypto.randomBytes(16).toString('hex')
      const all = Object.entries((meta().pending ??= {}))
      all.push([token, { data, at: now }])
      meta().pending = Object.fromEntries(all.slice(-PENDING_KEPT))
      save()
      return token
    },
    /** Reads a pending action without spending it. Null when unknown or older than an hour. */
    peekPending(token, now) {
      if (typeof token !== 'string' || !TOKEN.test(token)) return null
      const held = meta().pending
      const entry = held && Object.hasOwn(held, token) ? held[token] : null
      if (!entry || now - entry.at > PENDING_TTL_MS) return null
      return entry.data
    },
    /** Reads a pending action and spends it: a second press of the same button finds nothing. */
    takePending(token, now) {
      const data = this.peekPending(token, now)
      if (typeof token === 'string' && TOKEN.test(token) && meta().pending && Object.hasOwn(meta().pending, token)) {
        delete meta().pending[token]
        save()
      }
      return data
    },
    /**
     * How many bytes of ticket attachments this project has copied onto this PC on `day`. The
     * day is handed in, so this file never has to decide what "today" means.
     */
    attachmentBytesOn(projectId, day) {
      const record = (meta().attachments ??= {})[projectKey(projectId)]
      return record?.day === day ? Number(record.bytes) || 0 : 0
    },
    /** Adds to that count, starting again when the day has turned. Answers the new total. */
    addAttachmentBytes(projectId, day, bytes) {
      const key = projectKey(projectId)
      const all = (meta().attachments ??= {})
      const kept = all[key]?.day === day ? Number(all[key].bytes) || 0 : 0
      all[key] = { day, bytes: kept + Math.max(0, Number(bytes) || 0) }
      save()
      return all[key].bytes
    },
    /** The identifier of every session still open, so their saved files are never cleared. */
    openIdentifiers() {
      const names = []
      for (const [threadTs, session] of Object.entries(sessions)) {
        if (threadTs.startsWith('#') || session?.closed) continue
        const name = String(session?.identifier ?? '').trim()
        if (name) names.push(name)
      }
      return names
    },
    /**
     * Which thread is holding an in-place project, if any: its own checkout takes one session
     * at a time. The thread that took it keeps it until that session is closed.
     *
     * An open session holds the project whether or not its first turn finished. `started` is
     * set after Claude returns, so a desk stopped mid-turn would otherwise leave the checkout
     * unheld, and the next request would commit on top of work the first one had begun. The
     * way out of a session that never ran is `close`, which is what releases it.
     */
    inPlaceHolder(projectId) {
      if (typeof projectId !== 'string' || projectId === '') return null
      for (const [threadTs, session] of Object.entries(sessions)) {
        if (threadTs.startsWith('#')) continue
        if (session?.projectId === projectId && session?.mode === 'in-place' && !session?.closed) {
          return threadTs
        }
      }
      return null
    },
  }
}
