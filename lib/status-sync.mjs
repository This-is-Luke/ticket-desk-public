/**
 * Keeps a ticket's Linear state in step with the session working on it: In Progress when
 * work starts, Done when the session is closed, and back to the start of the board when QA
 * fails the task and it has to be done again.
 *
 * Like the requester comment, this is a courtesy. It never throws and never blocks the work;
 * it answers { ok, reason } so the caller can log or show what happened. Everything that can
 * be decided without Linear is decided first, so a skip costs no request.
 */

import { moveJiraIssue as realMoveJiraIssue } from './jira.mjs'
import { findTeam as realFindTeam, pickState, setIssueState as realSetIssueState } from './linear-write.mjs'

/**
 * The three moments a ticket is moved for, named as Linear's own state types so one word
 * serves as both the moment and the state to look for: `started` when work begins,
 * `completed` when the session is closed, `unstarted` when it goes back to being waiting work.
 */
const TARGETS = new Set(['started', 'completed', 'unstarted'])
const TEAM_PREFIX = /^([A-Z][A-Z0-9]{0,9})-/
/** Which Jira status a project names for each moment, and how to say that moment in English. */
const JIRA_STATUS = {
  started: { field: 'startStatus', when: 'when work starts' },
  completed: { field: 'closeStatus', when: 'when a session is closed' },
  unstarted: { field: 'reopenStatus', when: 'when QA sends a task back' },
}

const skip = (reason) => ({ ok: false, reason })

/**
 * The same courtesy for a project whose tickets live in Jira. A Jira board is usually read by
 * people other than the owner, so nothing moves unless the project names the status: there is
 * no guessing at "the in-progress one".
 */
async function syncJiraStatus({ jira, project, session, to, deps }) {
  if (!jira) return skip('not syncing the ticket state: Jira is not set up on this computer')
  if (project?.syncStatus === false) return skip('not syncing the ticket state: this project has status sync turned off')
  if (!TARGETS.has(to)) return skip(`not syncing the ticket state: "${to}" is not a moment a ticket is moved for`)
  if (session?.direct) return skip('not syncing the ticket state: this session was started directly, with no ticket behind it')
  if (!session?.issueId) return skip('not syncing the ticket state: this session has no ticket behind it')

  const identifier = typeof session.identifier === 'string' ? session.identifier : ''
  const wanted = JIRA_STATUS[to]
  const statusName = project.intake[wanted.field]
  if (!statusName) {
    return skip(`not moving ${identifier}: this project has no status set for ${wanted.when}`)
  }
  const moveIssue = deps?.moveIssue ?? realMoveJiraIssue
  try {
    const result = await moveIssue(jira, { issueId: session.issueId, statusName, ...(deps?.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}) })
    if (!result?.moved) return skip(`could not move ${identifier} in Jira: ${result?.reason ?? 'no reason given'}`)
    return { ok: true, reason: `moved ${identifier} to "${result.to}" in Jira` }
  } catch (error) {
    return skip(`could not move ${identifier} to "${statusName}" in Jira: ${error?.message ?? error}`)
  }
}

export async function syncTicketStatus({ apiKey, jira = null, project, session, to, deps = {} } = {}) {
  if (project?.intake?.kind === 'jira') return syncJiraStatus({ jira, project, session, to, deps })
  if (!apiKey) return skip('not syncing the ticket state: there is no Linear API key')
  if (project?.syncStatus === false) return skip('not syncing the ticket state: this project has status sync turned off')
  if (!TARGETS.has(to)) return skip(`not syncing the ticket state: "${to}" is not a moment a ticket is moved for`)
  if (session?.direct) return skip('not syncing the ticket state: this session was started directly, with no ticket behind it')
  if (!session?.issueId) return skip('not syncing the ticket state: this session has no Linear ticket behind it')

  const identifier = typeof session.identifier === 'string' ? session.identifier : ''
  const teamKey = TEAM_PREFIX.exec(identifier)?.[1]
  if (!teamKey) {
    return skip(`not syncing the ticket state: "${identifier}" has no team key before its number`)
  }

  const findTeam = deps?.findTeam ?? realFindTeam
  const setIssueState = deps?.setIssueState ?? realSetIssueState
  const fetchImpl = deps?.fetchImpl ?? fetch
  // Without a shared cache from the caller, every call looks the team up again; still correct.
  const cache = deps?.cache instanceof Map ? deps.cache : new Map()

  let states
  try {
    states = cache.get(teamKey)
    if (!states) {
      const team = await findTeam(apiKey, teamKey, { fetchImpl })
      states = Array.isArray(team?.states) ? team.states : []
      cache.set(teamKey, states)
    }
  } catch (error) {
    return skip(`could not read the states of Linear team ${teamKey} for ${identifier}: ${error?.message ?? error}`)
  }

  const state = pickState(states, to)
  if (!state) {
    return skip(`Linear team ${teamKey} has no "${to}" state, so ${identifier} was left where it is`)
  }

  try {
    await setIssueState(apiKey, { issueId: session.issueId, stateId: state.id }, { fetchImpl })
  } catch (error) {
    // The cached state may have been renamed or removed in Linear since it was read; forgetting
    // it means the next attempt works from the team as it is now.
    cache.delete(teamKey)
    return skip(`could not move ${identifier} to "${state.name}" in Linear: ${error?.message ?? error}`)
  }
  return { ok: true, reason: `moved ${identifier} to "${state.name}" in Linear` }
}
