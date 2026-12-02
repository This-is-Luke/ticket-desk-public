/**
 * Jira Cloud's REST API: find the tickets handed to the desk, read one, comment on one, move
 * one.
 *
 * The same rules as lib/linear.mjs. A value from configuration is checked against a strict
 * shape before it goes anywhere near a query, and a value from a person travels as data, never
 * as part of a query or a path. The token appears in one header and in no error message.
 *
 * A ticket is "handed to the desk" by a label, not by being new: a ticket can be given the
 * label long after it was filed. So there is no cursor here, only "which open tickets carry
 * the label now" — see lib/intake-jira.mjs for what is done with the answer.
 */

import { isValidIdentifier } from './projects.mjs'

const PROJECT_KEY = /^[A-Z][A-Z0-9]{0,9}$/
const LABEL = /^[A-Za-z0-9][A-Za-z0-9_-]{0,49}$/
const ISSUE_ID = /^[0-9]{1,20}$/
const ASSIGNEES = new Set(['me', 'anyone'])
const FIELDS = ['summary', 'description', 'created', 'priority', 'reporter']

/** How many pages of labelled tickets one search may read before it is called an error. */
const MAX_PAGES = 20
const PAGE_SIZE = 50
/** A description is information for a session, not an archive: this much and no more. */
const TEXT_MAX = 60_000
const ADF_DEPTH_MAX = 40

/**
 * The site, the account and the token, or null when Jira is not set up at all. A site that is
 * set but is not a plain https address is a mistake worth stopping for, because every request
 * would carry the token to it.
 */
export function jiraAuth(config = {}) {
  const site = String(config.jiraSite ?? '').trim()
  const email = String(config.jiraEmail ?? '').trim()
  const token = String(config.jiraApiToken ?? '').trim()
  if (!site || !email || !token) return null
  let parsed
  try {
    parsed = new URL(site)
  } catch {
    throw new Error('ticket-desk: JIRA_SITE must be an address such as https://example.atlassian.net')
  }
  const bare = parsed.pathname === '/' && !parsed.search && !parsed.hash && !parsed.username && !parsed.password
  if (parsed.protocol !== 'https:' || !bare) {
    throw new Error('ticket-desk: JIRA_SITE must be a plain https address with nothing after the host')
  }
  return { site: parsed.origin, email, token }
}

/** The search for one project's handed-over tickets. Every value is checked, then quoted. */
export function labelledJql({ projectKey, label, assignee = 'me' } = {}) {
  if (!PROJECT_KEY.test(String(projectKey ?? ''))) throw new Error(`Jira: project key must match ${PROJECT_KEY.source}`)
  if (!LABEL.test(String(label ?? ''))) throw new Error(`Jira: label must match ${LABEL.source}`)
  if (!ASSIGNEES.has(assignee)) throw new Error('Jira: assignee must be "me" or "anyone"')
  return [
    `project = "${projectKey}"`,
    `labels = "${label}"`,
    ...(assignee === 'me' ? ['assignee = currentUser()'] : []),
    'statusCategory != Done',
  ].join(' AND ') + ' ORDER BY created ASC'
}

function walk(node, depth) {
  if (!node || typeof node !== 'object' || depth > ADF_DEPTH_MAX) return ''
  const kids = Array.isArray(node.content) ? node.content : []
  const inline = () => kids.map((kid) => walk(kid, depth + 1)).join('')
  const blocks = () => kids.map((kid) => walk(kid, depth + 1)).filter((part) => part !== '').join('\n\n')
  switch (node.type) {
    case 'text':
      return typeof node.text === 'string' ? node.text : ''
    case 'hardBreak':
      return '\n'
    case 'mention':
    case 'emoji':
    case 'status':
      return String(node.attrs?.text ?? node.attrs?.shortName ?? '')
    case 'inlineCard':
    case 'blockCard':
    case 'embedCard':
      return String(node.attrs?.url ?? '')
    case 'media':
    case 'mediaInline':
      return '[attached file]'
    case 'codeBlock':
      return `\`\`\`\n${inline()}\n\`\`\``
    case 'bulletList':
    case 'orderedList':
    case 'taskList':
      return kids.map((kid) => `- ${walk(kid, depth + 1)}`).join('\n')
    case 'listItem':
    case 'taskItem':
      return kids.map((kid) => walk(kid, depth + 1)).filter(Boolean).join('\n  ')
    case 'tableRow':
      return kids.map((kid) => walk(kid, depth + 1)).join(' | ')
    case 'paragraph':
    case 'heading':
      return inline()
    default:
      return blocks()
  }
}

/** Jira's document format as plain text. Anything it does not recognise is read for its text. */
export function adfToText(doc) {
  if (typeof doc === 'string') return doc.slice(0, TEXT_MAX)
  return walk(doc, 0).trim().slice(0, TEXT_MAX)
}

/** Plain text as a Jira document: a paragraph per block, line breaks kept, nothing interpreted. */
export function textToAdf(text) {
  const blocks = String(text ?? '')
    .split(/\n{2,}/)
    .map((block) => block.trim())
    .filter(Boolean)
  const paragraph = (block) => ({
    type: 'paragraph',
    content: block.split('\n').flatMap((line, index) => [
      ...(index > 0 ? [{ type: 'hardBreak' }] : []),
      ...(line ? [{ type: 'text', text: line }] : []),
    ]),
  })
  return { type: 'doc', version: 1, content: (blocks.length > 0 ? blocks : ['(empty)']).map(paragraph) }
}

async function ask(auth, method, path, body, fetchImpl) {
  const response = await fetchImpl(`${auth.site}${path}`, {
    method,
    headers: {
      authorization: `Basic ${Buffer.from(`${auth.email}:${auth.token}`).toString('base64')}`,
      accept: 'application/json',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const result = await response.json().catch(() => ({}))
  if (!response.ok) {
    const said = [...(Array.isArray(result?.errorMessages) ? result.errorMessages : []), ...Object.values(result?.errors ?? {})]
    const detail = said.map(String).join('; ').slice(0, 300)
    throw new Error(`Jira request failed: ${response.status}${detail ? ` ${detail}` : ''}`)
  }
  return result ?? {}
}

/**
 * The one way anything in this desk makes a Jira request. It is exported so that a module
 * reading something this file does not read — lib/ticket-context.mjs reads a ticket's comments,
 * its subtasks and its parent — does not build the authorization header a second time. How the
 * desk talks to Jira is settled here and nowhere else.
 */
export const jiraAsk = ask

function toTicket(auth, issue) {
  const fields = issue?.fields ?? {}
  const created = new Date(fields.created ?? '')
  return {
    id: String(issue.id ?? ''),
    identifier: String(issue.key ?? ''),
    title: String(fields.summary ?? ''),
    description: adfToText(fields.description),
    url: `${auth.site}/browse/${issue.key}`,
    createdAt: Number.isNaN(created.getTime()) ? '' : created.toISOString(),
    priority: String(fields.priority?.name ?? ''),
    creator: String(fields.reporter?.displayName ?? ''),
    source: 'Jira',
  }
}

/**
 * Every open ticket of one project that carries the label, oldest first. A ticket whose key is
 * not of that project is dropped whatever the search returned: the project is decided here, by
 * the key, as well as in the query.
 */
export async function searchLabelled(auth, { projectKey, label, assignee = 'me', fetchImpl = fetch, maxPages = MAX_PAGES } = {}) {
  if (!auth) throw new Error('Jira: not set up on this computer')
  const jql = labelledJql({ projectKey, label, assignee })
  const tickets = []
  let nextPageToken
  for (let page = 0; ; page += 1) {
    if (page >= maxPages) throw new Error(`Jira: more than ${maxPages} pages of labelled tickets in ${projectKey}; narrow the label`)
    const result = await ask(auth, 'POST', '/rest/api/3/search/jql', { jql, fields: FIELDS, maxResults: PAGE_SIZE, ...(nextPageToken ? { nextPageToken } : {}) }, fetchImpl)
    for (const issue of Array.isArray(result.issues) ? result.issues : []) {
      const key = String(issue?.key ?? '')
      if (!isValidIdentifier(key) || key.slice(0, key.indexOf('-')) !== projectKey) continue
      if (!ISSUE_ID.test(String(issue.id ?? ''))) continue
      tickets.push(toTicket(auth, issue))
    }
    nextPageToken = typeof result.nextPageToken === 'string' && result.nextPageToken ? result.nextPageToken : undefined
    if (!nextPageToken || result.isLast === true) break
  }
  return tickets.sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0))
}

/** The ticket as it reads now, or null for an identifier this will not look up. */
export async function fetchJiraTicket(auth, identifier, { fetchImpl = fetch } = {}) {
  if (!auth || !isValidIdentifier(identifier)) return null
  const issue = await ask(auth, 'GET', `/rest/api/3/issue/${identifier}?fields=${FIELDS.join(',')}`, undefined, fetchImpl)
  if (!issue?.key) throw new Error(`Jira lookup failed: no ticket ${identifier}`)
  return toTicket(auth, issue)
}

function issuePath(issueId) {
  if (!ISSUE_ID.test(String(issueId ?? ''))) throw new Error('Jira: that is not an issue id')
  return `/rest/api/3/issue/${issueId}`
}

export async function commentOnJiraIssue(auth, { issueId, body, fetchImpl = fetch } = {}) {
  if (!auth) throw new Error('Jira: not set up on this computer')
  await ask(auth, 'POST', `${issuePath(issueId)}/comment`, { body: textToAdf(body) }, fetchImpl)
}

/**
 * Moves a ticket to the status of that name, if its workflow allows the move from where it is.
 * Answers rather than throws when it does not: a ticket that cannot be moved is not a failure
 * of the work.
 */
export async function moveJiraIssue(auth, { issueId, statusName, fetchImpl = fetch } = {}) {
  if (!auth) throw new Error('Jira: not set up on this computer')
  const wanted = String(statusName ?? '').trim().toLowerCase()
  const path = `${issuePath(issueId)}/transitions`
  const result = await ask(auth, 'GET', path, undefined, fetchImpl)
  const transitions = Array.isArray(result.transitions) ? result.transitions : []
  const match = transitions.find((transition) => String(transition?.to?.name ?? '').toLowerCase() === wanted)
  if (!match) {
    const reachable = transitions.map((transition) => transition?.to?.name).filter(Boolean).join(', ') || 'nowhere'
    return { moved: false, reason: `no move to "${statusName}" from where the ticket is; it can go to: ${reachable}` }
  }
  await ask(auth, 'POST', path, { transition: { id: String(match.id) } }, fetchImpl)
  return { moved: true, to: match.to.name }
}

/** Whose token this is: what `doctor` shows, and proof the three settings work together. */
export async function whoAmI(auth, { fetchImpl = fetch } = {}) {
  if (!auth) throw new Error('Jira: not set up on this computer')
  const me = await ask(auth, 'GET', '/rest/api/3/myself', undefined, fetchImpl)
  return { accountId: String(me.accountId ?? ''), name: String(me.displayName ?? '') }
}
