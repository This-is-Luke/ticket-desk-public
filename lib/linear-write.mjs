/**
 * Linear's GraphQL API, write side: find a team and a project, create a project or an issue,
 * move an issue to another state, read an issue's team, project and state.
 *
 * The same rules as lib/linear.mjs. Every user-supplied value travels as a GraphQL variable,
 * never interpolated into the query text. The API key goes in the `authorization` header with
 * no `Bearer` prefix. Anything that is not a clear success throws: a write that may not have
 * happened must never be reported as done.
 *
 * The query shapes below were written from the documented schema, not checked against the live
 * API. Each one is a named constant so a correction touches one string.
 */

import { isValidIdentifier } from './config.mjs'

const ENDPOINT = 'https://api.linear.app/graphql'

const TEAM_BY_KEY = `query TeamByKey($key: String!) {
  teams(filter: { key: { eq: $key } }) {
    nodes { id key name states { nodes { id name type position } } }
  }
}`

const PROJECT_BY_NAME = `query ProjectByName($name: String!, $teamId: ID!) {
  projects(filter: { name: { eq: $name }, accessibleTeams: { some: { id: { eq: $teamId } } } }) {
    nodes { id name url }
  }
}`

const CREATE_PROJECT = `mutation CreateProject($input: ProjectCreateInput!) {
  projectCreate(input: $input) { success project { id name url } }
}`

const CREATE_ISSUE = `mutation CreateIssue($input: IssueCreateInput!) {
  issueCreate(input: $input) { success issue { id identifier url } }
}`

const SET_ISSUE_STATE = `mutation SetIssueState($id: String!, $input: IssueUpdateInput!) {
  issueUpdate(id: $id, input: $input) { success }
}`

const ISSUE_META = `query IssueMeta($id: String!) {
  issue(id: $id) { id identifier team { key } project { name } state { type } }
}`

// Linear marks a refusal on permission grounds in more than one way: the HTTP status, an
// error type or code, or only the wording. Any of them means the same thing to the person.
const DENIED_STATUS = new Set([401, 403])
const DENIED_CODES = new Set(['FORBIDDEN', 'UNAUTHORIZED', 'AUTHENTICATION_ERROR'])
const DENIED_TYPES = new Set(['forbidden', 'authentication error'])
const DENIED_WORDS = /permission|forbidden|not authori[sz]ed|unauthori[sz]ed|access denied|not allowed/i
const NOT_FOUND_WORDS = /entity not found|could not find referenced/i

const present = (value) => value !== undefined && value !== null && value !== ''
const text = (value) => (typeof value === 'string' ? value.trim() : '')

class LinearError extends Error {
  constructor(message, { notFound = false } = {}) {
    super(message)
    this.notFound = notFound
  }
}

function refusal(action, status, errors) {
  const first = Array.isArray(errors) ? errors[0] : undefined
  const said = first?.extensions?.userPresentableMessage ?? first?.message ?? ''
  const detail = said ? `${said}${status && status !== 200 ? `, HTTP ${status}` : ''}` : `HTTP ${status}`
  const denied =
    DENIED_STATUS.has(status) ||
    DENIED_CODES.has(String(first?.extensions?.code ?? '').toUpperCase()) ||
    DENIED_TYPES.has(String(first?.extensions?.type ?? '').toLowerCase()) ||
    DENIED_WORDS.test(said)
  if (denied) {
    return new LinearError(
      `Linear refused to ${action}: the API key lacks permission to do this (${detail}). ` +
        'Use a key whose user can make this change in that team.'
    )
  }
  return new LinearError(`Linear could not ${action}: ${detail}`, { notFound: NOT_FOUND_WORDS.test(said) })
}

// A copy of the private helper in lib/linear.mjs, which cannot be imported; this one also tells
// a permission refusal apart and reports what was being attempted.
async function ask(apiKey, query, variables, fetchImpl, action) {
  let response
  try {
    response = await fetchImpl(ENDPOINT, {
      method: 'POST',
      headers: { authorization: apiKey, 'content-type': 'application/json' },
      body: JSON.stringify({ query, variables }),
    })
  } catch (error) {
    throw new LinearError(`Linear could not ${action}: Linear could not be reached (${error.message})`)
  }
  const result = await response.json().catch(() => ({}))
  if (!response.ok || result?.errors?.length > 0) throw refusal(action, response.status, result?.errors)
  return result?.data ?? {}
}

function need(value, message) {
  if (!present(value)) throw new Error(`Linear: ${message}`)
}

/** The team with that key, and its workflow states. Throws when there is no such team. */
export async function findTeam(apiKey, teamKey, { fetchImpl = fetch } = {}) {
  need(apiKey, 'no API key')
  need(text(teamKey), 'a team key is required')

  const data = await ask(apiKey, TEAM_BY_KEY, { key: teamKey }, fetchImpl, `read team ${teamKey}`)
  const nodes = data.teams?.nodes
  if (!Array.isArray(nodes)) throw new Error(`Linear gave no answer about team ${teamKey}`)
  const team = nodes.find((node) => node?.key === teamKey)
  if (!team?.id) throw new Error(`Linear has no team with the key ${teamKey}`)
  const states = Array.isArray(team.states?.nodes) ? team.states.nodes : []
  return {
    id: team.id,
    key: team.key,
    name: team.name ?? '',
    states: states.map((state) => ({
      id: state.id,
      name: state.name ?? '',
      type: state.type ?? '',
      position: state.position,
    })),
  }
}

/** The project of exactly that name in that team, or null when there is none. */
export async function findProject(apiKey, { teamId, name } = {}, { fetchImpl = fetch } = {}) {
  need(apiKey, 'no API key')
  need(teamId, 'a team id is required to find a project')
  need(text(name), 'a project name is required')

  const data = await ask(apiKey, PROJECT_BY_NAME, { name, teamId }, fetchImpl, `look up project "${name}"`)
  const nodes = data.projects?.nodes
  if (!Array.isArray(nodes)) throw new Error(`Linear gave no answer about project "${name}"`)
  // The filter should already be exact; checking again means a looser match on Linear's side
  // can never attach work to a project with a similar name.
  const project = nodes.find((node) => node?.name === name && node?.id)
  return project ? { id: project.id, name: project.name, url: project.url ?? '' } : null
}

export async function createProject(apiKey, { teamId, name, description } = {}, { fetchImpl = fetch } = {}) {
  need(apiKey, 'no API key')
  need(teamId, 'a team id is required to create a project')
  need(text(name), 'a project name is required')

  const input = { name, teamIds: [teamId] }
  if (present(description)) input.description = description
  const data = await ask(apiKey, CREATE_PROJECT, { input }, fetchImpl, `create project "${name}"`)
  const project = data.projectCreate?.project
  if (data.projectCreate?.success !== true || !project?.id) {
    throw new Error(`Linear did not confirm project "${name}" was created`)
  }
  return { id: project.id, name: project.name ?? name, url: project.url ?? '' }
}

export async function createIssue(
  apiKey,
  { teamId, projectId, title, description, stateId } = {},
  { fetchImpl = fetch } = {}
) {
  need(apiKey, 'no API key')
  need(teamId, 'a team id is required to create a ticket')
  need(text(title), 'a ticket title is required')

  // Linear reads an explicit null as "clear this", so a field not given is left out entirely.
  const input = { teamId }
  if (present(projectId)) input.projectId = projectId
  input.title = title
  if (present(description)) input.description = description
  if (present(stateId)) input.stateId = stateId
  const data = await ask(apiKey, CREATE_ISSUE, { input }, fetchImpl, `create ticket "${title}"`)
  const issue = data.issueCreate?.issue
  if (data.issueCreate?.success !== true || !issue?.id) {
    throw new Error(`Linear did not confirm ticket "${title}" was created`)
  }
  return { id: issue.id, identifier: issue.identifier ?? '', url: issue.url ?? '' }
}

export async function setIssueState(apiKey, { issueId, stateId } = {}, { fetchImpl = fetch } = {}) {
  need(apiKey, 'no API key')
  need(issueId, 'an issue id is required to change its state')
  need(stateId, 'a state id is required')

  const data = await ask(
    apiKey,
    SET_ISSUE_STATE,
    { id: issueId, input: { stateId } },
    fetchImpl,
    'change the state of a ticket'
  )
  if (data.issueUpdate?.success !== true) {
    throw new Error('Linear did not confirm the ticket state was changed')
  }
}

/**
 * Which team, project and kind of state an issue is in, or null when there is no such issue.
 * A malformed identifier is null without asking, as in fetchTicket.
 */
export async function fetchIssueMeta(apiKey, identifier, { fetchImpl = fetch } = {}) {
  need(apiKey, 'no API key')
  if (!isValidIdentifier(identifier)) return null

  let data
  try {
    data = await ask(apiKey, ISSUE_META, { id: identifier }, fetchImpl, `read ticket ${identifier}`)
  } catch (error) {
    // Linear answers an unknown identifier with an error rather than a null issue.
    if (error instanceof LinearError && error.notFound) return null
    throw error
  }
  if (!('issue' in data)) throw new Error(`Linear gave no answer about ticket ${identifier}`)
  const issue = data.issue
  if (!issue) return null
  return {
    id: issue.id ?? '',
    identifier: issue.identifier ?? identifier,
    teamKey: issue.team?.key ?? '',
    projectName: issue.project?.name ?? null,
    stateType: issue.state?.type ?? null,
  }
}

/** The lowest-position state of that type, or null when the team has none. */
export function pickState(states, type) {
  if (!Array.isArray(states)) return null
  let best = null
  for (const state of states) {
    if (state?.type !== type) continue
    if (best === null || Number(state.position) < Number(best.position)) best = state
  }
  return best
}
