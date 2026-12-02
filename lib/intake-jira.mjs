/**
 * Jira intake: a ticket given the project's label becomes a card in the project's Slack channel.
 *
 * Linear intake watches for new tickets and walks a cursor through them. Here the signal is a
 * label, which a person can put on a ticket of any age, so each round simply asks which open
 * tickets carry it now and cards the ones it has not carded.
 *
 * What it remembers is exactly "the labelled tickets already carded". A ticket that loses the
 * label, or is finished, drops out of that list, so giving a ticket the label a second time
 * is how a person asks for a second card. A search that fails changes nothing.
 */

import { buildTicketCard } from './card.mjs'
import { MAX_CARDS_PER_ROUND } from './intake-linear.mjs'
import { searchLabelled } from './jira.mjs'

export async function pollJiraOnce({
  project,
  auth,
  store,
  postCard,
  postNote = null,
  maxCards = MAX_CARDS_PER_ROUND,
  search = searchLabelled,
  fetchImpl,
}) {
  const intake = project.intake ?? {}
  // Thrown before anything is read or written, so a failed search forgets nothing.
  const tickets = await search(auth, { projectKey: intake.projectKey, label: intake.label, assignee: intake.assignee, fetchImpl })

  const labelled = new Set(tickets.map((ticket) => ticket.id))
  const state = store.getIntake(project.id) ?? {}
  // Only what is still labelled is kept: this is what lets a re-added label card again.
  const seen = (Array.isArray(state.seen) ? state.seen : []).filter((id) => labelled.has(id))
  const save = () => store.setIntake(project.id, { cursor: null, seen })
  save()

  let posted = 0
  let waiting = 0
  for (const ticket of tickets) {
    if (!ticket.id || seen.includes(ticket.id)) continue
    if (posted >= maxCards) {
      waiting += 1
      continue
    }
    // A failure here propagates: the tickets carded before it are saved, this one is not, so
    // the next round posts it.
    await postCard(buildTicketCard(ticket, { projectId: project.id }))
    seen.push(ticket.id)
    posted += 1
    save()
  }

  if (waiting > 0 && postNote) {
    await postNote(
      `:inbox_tray: ${waiting} more labelled ticket${waiting === 1 ? ' is' : 's are'} waiting in Jira. ` +
        'They will appear here as these ones are dealt with.'
    )
  }
  return { posted }
}

/**
 * One timer for every Jira project. Returns `stop()`, `poll()` and `ready` for the first round.
 * Each project's round is independent, one at a time, and its failure is logged once and again
 * once when it recovers.
 */
export function startJiraIntake({
  projects,
  auth,
  store,
  postCardFor,
  postNoteFor = null,
  pollSeconds,
  log = console.error,
  search = searchLabelled,
  fetchImpl,
}) {
  const current = () => ((typeof projects === 'function' ? projects() : projects) ?? []).filter((project) => project.intake?.kind === 'jira')

  if (!auth) {
    const waiting = current()
    if (waiting.length > 0) {
      log(
        `ticket-desk: JIRA_SITE, JIRA_EMAIL and JIRA_API_TOKEN are not all set, so Jira intake is off for ${waiting.length} project(s): ${waiting
          .map((project) => project.id)
          .join(', ')}. Tickets will not reach Slack.`
      )
    }
    return { stop() {}, poll: () => Promise.resolve(), ready: Promise.resolve() }
  }

  const failing = new Map()
  const inFlight = new Set()
  const tick = async (project) => {
    if (inFlight.has(project.id)) return
    inFlight.add(project.id)
    try {
      await pollJiraOnce({ project, auth, store, postCard: postCardFor(project), postNote: postNoteFor?.(project) ?? null, search, fetchImpl })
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
  const poll = () => Promise.all(current().map((project) => tick(project))).then(() => undefined)
  const timer = setInterval(() => void poll(), interval)
  timer.unref?.()
  return {
    ready: poll(),
    poll,
    stop() {
      clearInterval(timer)
    },
  }
}
