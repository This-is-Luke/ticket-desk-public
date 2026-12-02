/**
 * Poll intake: new Linear tickets become cards in their project's Slack channel.
 *
 * There is no cloud service in this path. The daemon asks Linear for tickets filed since its
 * own cursor, posts a card for each, and only then records the ticket as seen — so a Slack
 * failure leaves the ticket to be retried on the next poll rather than losing or duplicating
 * it. Each project gets its own timer: one project's bad key or bad channel cannot stop
 * another's intake.
 */

import { buildTicketCard } from './card.mjs'
import { fetchNewIssues } from './linear.mjs'

const SEEN_KEPT = 500

/**
 * How many cards one round may post for one project. Nobody has to act for a card to be posted,
 * its files fetched and uploaded, so an unbounded round is an unbounded amount of work started
 * by whoever can file a ticket. What is left over is counted in one line and posted next round:
 * the cursor only ever moves past a ticket that was carded, so nothing is lost by waiting.
 */
export const MAX_CARDS_PER_ROUND = 20

/**
 * How far before the desk's own clock the first cursor is set. The desk's clock and Linear's
 * are not the same clock, and a `createdAt` filter on a cursor from the wrong one would skip
 * every ticket filed in the difference.
 */
const FIRST_CURSOR_MARGIN_MS = 2 * 60 * 1000

/** Where a project's intake starts reading when it has never read before. */
function firstCursor(startedAt) {
  const at = Date.parse(startedAt)
  return Number.isNaN(at) ? startedAt : new Date(at - FIRST_CURSOR_MARGIN_MS).toISOString()
}

/** `2026-11-27 09:04 UTC` — a fixed, locale-free form, so the card reads the same everywhere. */
function filedAt(iso) {
  const time = new Date(iso)
  if (Number.isNaN(time.getTime())) return 'earlier'
  return `${time.toISOString().slice(0, 10)} ${time.toISOString().slice(11, 16)} UTC`
}

/**
 * One pass for one project. Returns how many cards it posted; rethrows a posting failure
 * after saving the tickets that did get posted.
 */
export async function pollOnce({
  project,
  apiKey,
  store,
  postCard,
  postNote = null,
  maxCards = MAX_CARDS_PER_ROUND,
  now = () => Date.now(),
  startedAt,
  fetchImpl = fetch,
}) {
  const state = store.getIntake(project.id) ?? {}
  const seen = Array.isArray(state.seen) ? [...state.seen] : []
  // The seen-list is read afresh for every ticket and merged on every write. Other parts of
  // the desk mark tickets as seen while a round is in progress (tickets it created itself),
  // and a round that wrote back its own starting copy would wipe those marks.
  const seenNow = () => {
    const current = store.getIntake(project.id)?.seen
    return Array.isArray(current) ? current : []
  }

  // A desk that has just been set up starts from now, so it is not flooded with old tickets.
  if (!state.cursor) {
    store.setIntake(project.id, { cursor: firstCursor(startedAt), seen })
    return { posted: 0 }
  }

  // A project with no poll intake has no team key; fetchNewIssues then refuses by name.
  const intake = project.intake ?? {}
  const tickets = await fetchNewIssues(apiKey, {
    teamKey: intake.teamKey,
    linearProject: intake.linearProject,
    since: state.cursor,
    fetchImpl,
  })

  let cursor = state.cursor
  let posted = 0
  let waiting = 0
  for (const ticket of tickets) {
    if (!ticket.id || seenNow().includes(ticket.id)) continue
    if (posted >= maxCards) {
      waiting += 1
      continue
    }
    const createdAt = ticket.createdAt || new Date(now()).toISOString()
    const note =
      createdAt < startedAt ? `Filed ${filedAt(createdAt)} while this PC was off.` : undefined

    // A failure here is left to propagate: whatever was posted before this ticket is already
    // recorded, this ticket is not, so the next poll picks it up from the unmoved cursor.
    await postCard(buildTicketCard(ticket, { projectId: project.id, note }))

    if (createdAt > cursor) cursor = createdAt
    posted += 1
    const merged = seenNow()
    if (!merged.includes(ticket.id)) merged.push(ticket.id)
    store.setIntake(project.id, { cursor, seen: merged.slice(-SEEN_KEPT) })
  }

  // One line for the whole backlog, rather than a channel full of cards nobody asked for.
  if (waiting > 0 && postNote) {
    await postNote(
      `:inbox_tray: ${waiting} more new ticket${waiting === 1 ? '' : 's'} are waiting in Linear. ` +
        'They will appear here as these ones are dealt with.'
    )
  }

  return { posted }
}

/**
 * Starts one timer per poll project. Returns `stop()`, plus `ready` for the first round so a
 * caller (or a test) can wait for it. A project's failure is logged once, and again once when
 * it recovers, rather than on every poll.
 */
export function startIntake({
  projects,
  apiKey,
  store,
  postCardFor,
  postNoteFor = null,
  pollSeconds,
  log = console.error,
  now = () => Date.now(),
  fetchImpl = fetch,
}) {
  // `projects` may be a list, or a function answering the current list. With a function the
  // intake follows the registry as it changes and is never restarted: restarting it let a round
  // still running and the first round of its replacement both post the same ticket.
  const current = () => ((typeof projects === 'function' ? projects() : projects) ?? []).filter((project) => project.intake?.kind === 'poll')
  const polled = current()
  const startedAt = new Date(now()).toISOString()

  if (polled.length > 0 && !apiKey) {
    log(
      `ticket-desk: LINEAR_API_KEY is not set, so Linear poll intake is off for ${polled.length} project(s): ${polled
        .map((project) => project.id)
        .join(', ')}. Tickets will not reach Slack.`
    )
    return { stop() {}, ready: Promise.resolve() }
  }

  const timers = []
  const failing = new Map()
  /**
   * One round at a time per project. A round can outlast the interval — up to forty pages from
   * Linear, then one Slack post per card at about one a second — and two rounds reading the
   * same unmoved cursor would post every ticket in the batch twice.
   */
  const inFlight = new Set()

  const tick = async (project) => {
    if (inFlight.has(project.id)) return
    inFlight.add(project.id)
    try {
      await pollOnce({
        project,
        apiKey,
        store,
        postCard: postCardFor(project),
        postNote: postNoteFor?.(project) ?? null,
        now,
        startedAt,
        fetchImpl,
      })
      if (failing.get(project.id)) {
        failing.set(project.id, false)
        log(`ticket-desk: intake for project ${project.id} is working again`)
      }
    } catch (error) {
      if (!failing.get(project.id)) {
        failing.set(project.id, true)
        log(`ticket-desk: intake for project ${project.id} failed: ${error.message}`)
      }
    } finally {
      inFlight.delete(project.id)
    }
  }

  const interval = Math.max(1, Math.round(Number(pollSeconds) * 1000) || 30000)
  /** One round for every project that is polled right now. Each is independent of the others. */
  const poll = () => Promise.all(current().map((project) => tick(project))).then(() => undefined)
  const timer = setInterval(() => void poll(), interval)
  timer.unref?.()
  timers.push(timer)

  return {
    ready: poll(),
    poll,
    stop() {
      for (const timer of timers) clearInterval(timer)
      timers.length = 0
    },
  }
}
