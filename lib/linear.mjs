/**
 * Linear's GraphQL API: read one ticket, find new tickets, comment on a ticket.
 *
 * Every user-supplied value travels as a GraphQL variable, never interpolated into the query
 * text. Linear takes the API key in the `authorization` header with no `Bearer` prefix.
 * Anything that is not a clear success throws: a half-read ticket must not look like a ticket.
 */

import { isValidIdentifier } from './config.mjs'

const ENDPOINT = 'https://api.linear.app/graphql'
const CLOSED_STATE_TYPES = new Set(['completed', 'canceled'])

const QUERY = `query Ticket($id: String!) {
  issue(id: $id) { id identifier title description url creator { name } }
}`

const NEW_ISSUES = `query NewIssues($filter: IssueFilter!, $limit: Int!, $after: String) {
  issues(filter: $filter, first: $limit, after: $after) {
    nodes {
      id identifier title description url createdAt priority priorityLabel
      creator { name }
      state { type }
    }
    pageInfo { hasNextPage endCursor }
  }
}`

// Linear decides which issues a single page holds, so one page is not "the new tickets": the
// cursor that walks past them would step over whatever was left out. Every page is read, up to
// this many, and more than that is an error rather than a quiet loss.
const MAX_PAGES = 40

const CREATE_COMMENT = `mutation TicketComment($input: CommentCreateInput!) {
  commentCreate(input: $input) { success }
}`

async function ask(apiKey, query, variables, fetchImpl) {
  const response = await fetchImpl(ENDPOINT, {
    method: 'POST',
    headers: { authorization: apiKey, 'content-type': 'application/json' },
    body: JSON.stringify({ query, variables }),
  })
  const result = await response.json().catch(() => ({}))
  if (!response.ok || result?.errors?.length > 0) {
    throw new Error(`Linear request failed: ${result?.errors?.[0]?.message ?? response.status}`)
  }
  return result?.data ?? {}
}

/** Reads the current ticket from Linear, so the session works from the latest wording. */
export async function fetchTicket(apiKey, identifier, { fetchImpl = fetch } = {}) {
  if (!apiKey || !isValidIdentifier(identifier)) return null
  const response = await fetchImpl(ENDPOINT, {
    method: 'POST',
    headers: { authorization: apiKey, 'content-type': 'application/json' },
    body: JSON.stringify({ query: QUERY, variables: { id: identifier } }),
  })
  const result = await response.json().catch(() => ({}))
  const issue = result?.data?.issue
  if (!response.ok || !issue) {
    throw new Error(`Linear lookup failed: ${result?.errors?.[0]?.message ?? response.status}`)
  }
  return {
    id: issue.id ?? '',
    identifier: issue.identifier,
    title: issue.title ?? '',
    description: issue.description ?? '',
    url: issue.url ?? '',
    creator: issue.creator?.name ?? '',
  }
}

/**
 * Open tickets of one team and one Linear project created after `since`, oldest first.
 * The order is settled here rather than trusted from the API, because the poll cursor
 * walks forward through it one ticket at a time.
 */
export async function fetchNewIssues(
  apiKey,
  { teamKey, linearProject, since, limit = 25, fetchImpl = fetch } = {}
) {
  if (!apiKey) throw new Error('Linear poll: no API key')
  if (!teamKey || !linearProject) throw new Error('Linear poll: a team key and a project are required')
  if (!since) throw new Error('Linear poll: a `since` time is required')

  // `gte`, not `gt`: two tickets can share a `createdAt` to the millisecond, and the poll
  // cursor is one of those timestamps. With `gt`, a ticket filed in the same millisecond as the
  // last one carded would be filtered out of every later fetch and never seen. The ticket on
  // the cursor comes back each round instead, and the caller's seen-set drops it.
  const filter = {
    team: { key: { eq: teamKey } },
    project: { name: { eq: linearProject } },
    createdAt: { gte: since },
    state: { type: { nin: [...CLOSED_STATE_TYPES] } },
  }
  const nodes = []
  let after = null
  let more = false
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const data = await ask(apiKey, NEW_ISSUES, { filter, limit, after }, fetchImpl)
    nodes.push(...(Array.isArray(data.issues?.nodes) ? data.issues.nodes : []))
    const info = data.issues?.pageInfo ?? {}
    more = info.hasNextPage === true && !!info.endCursor
    if (!more) break
    after = info.endCursor
  }
  if (more) {
    throw new Error(
      `Linear poll: too many new tickets to read in one pass (over ${MAX_PAGES * limit} since ${since}). ` +
        'Deal with some of them, or raise the page size.'
    )
  }

  return nodes
    .filter((node) => !CLOSED_STATE_TYPES.has(node?.state?.type))
    .map((node) => ({
      id: node.id ?? '',
      identifier: node.identifier ?? '',
      title: node.title ?? '',
      description: node.description ?? '',
      url: node.url ?? '',
      createdAt: node.createdAt ?? '',
      // Linear reports priority 0 as "No priority"; the card would rather say nothing.
      priority: node.priority ? (node.priorityLabel ?? '') : '',
      creator: node.creator?.name ?? '',
    }))
    .sort((left, right) => String(left.createdAt).localeCompare(String(right.createdAt)))
}

/** Adds a comment to a ticket. Throws unless Linear confirms it was created. */
export async function createComment(apiKey, { issueId, body, fetchImpl = fetch } = {}) {
  if (!apiKey) throw new Error('Linear comment: no API key')
  if (!issueId) throw new Error('Linear comment: an issue id is required')
  if (!String(body ?? '').trim()) throw new Error('Linear comment: a body is required')

  const data = await ask(apiKey, CREATE_COMMENT, { input: { issueId, body } }, fetchImpl)
  if (data.commentCreate?.success !== true) {
    throw new Error('Linear comment: Linear did not confirm the comment was created')
  }
}
