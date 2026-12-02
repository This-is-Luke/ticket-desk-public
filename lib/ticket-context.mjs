/**
 * Everything around a ticket that the ticket's own text does not hold: the comments people have
 * written on it, the subtasks under it, and the parent it belongs to.
 *
 * Why this exists: a ticket is often the smallest part of the story. The decision that changed
 * the work is in a comment, the real list of jobs is in the subtasks, and the reason any of it
 * matters is in the parent. A session given only the description starts from a worse brief than
 * the person who filed it had, and asks in Slack for something that was written down a week ago.
 *
 * Three rules shape every line here.
 *
 * It never throws. A session's start must not depend on a tracker being reachable: a failure
 * comes back as `{ ok: false, reason }` with empty lists, and the prompt builder then renders
 * nothing. Context is a courtesy, so it fails the way the desk's other courtesies do.
 *
 * It is bounded. A ticket can carry hundreds of comments and dozens of subtasks, and a session's
 * prompt is not an archive of a project. Each kind of thing has a cap, each piece of text is cut
 * to the length a Slack card cuts a description to, and whatever was left out is named in
 * `reason` rather than quietly dropped — a session that is told "older comments were not read"
 * can ask for them; one that is not told has been misled.
 *
 * Everything from a tracker is somebody else's words. This module reads and shapes them; it is
 * lib/prompt.mjs that fences and defangs them, and nothing here is ever treated as an
 * instruction.
 */

import { adfToText, jiraAsk as realJiraAsk } from './jira.mjs'
import { isValidIdentifier } from './projects.mjs'

const ENDPOINT = 'https://api.linear.app/graphql'

/**
 * How much of a ticket's surroundings one session is given.
 *
 * `text` is the same 2400 characters a Slack card shows of a description: enough to understand
 * what somebody meant, far short of a copy of the ticket. `subtaskComments` is small on purpose
 * — the last few words on a subtask say where it stands, and twenty subtasks each with their own
 * conversation would crowd out the ticket itself.
 */
export const CONTEXT_CAPS = Object.freeze({
  comments: 40,
  subtasks: 20,
  subtaskComments: 5,
  text: 2400,
})

/**
 * How long this courtesy may take. `request` is one round trip, the same ten seconds
 * lib/heartbeat.mjs gives its own call; `total` is the whole read, which on Jira is up to
 * twenty-three sequential requests and sits in front of a session's first turn. Neither is a
 * nicety: the Slack card already says the work has started by the time this runs, so a read
 * with no end would leave the thread silent and the card lying about what is happening. Past
 * the budget the read stops, keeps what it already has, and names the rest in `reason`.
 */
export const CONTEXT_TIMEOUTS = Object.freeze({ request: 10_000, total: 30_000 })

/** What a caller can ask for. Everything, unless it says otherwise. */
export const CONTEXT_WANTS = Object.freeze(['comments', 'subtasks', 'parent'])

/** A person's name and a ticket's title are labels, not prose. */
const NAME_MAX = 120
const TITLE_MAX = 300

/** What a Linear id looks like, for the case where only the issue id is known. */
const LINEAR_ID = /^[0-9a-fA-F][0-9a-fA-F-]{7,63}$/

const COMMENT_FIELDS = 'nodes { id createdAt body user { name } botActor { name } }'

/**
 * The query, and the variables that go with it, for what this caller actually wants. A read for
 * the comments alone asks for the comments alone: the parent and the subtask list are each
 * worth a request only to somebody who has not already been given them.
 *
 * Two things about the comment connections are deliberate.
 *
 * `first:` with `orderBy: createdAt`, not `last:`. A Linear connection comes back newest first,
 * so the first page of one is the newest comments and `hasNextPage` is what says older ones
 * exist. Reading the tail of such a connection would hand a session the opening of a discussion
 * and call it the latest word, and would then report "older comments were not read" about the
 * comments it had just read — both halves the wrong way round. The order is named in the query
 * rather than taken on trust, because the default sorts by when a comment was last edited,
 * which is not the order a conversation reads in. Written from the documented schema; the
 * client-side sort below puts whatever arrives into reading order either way.
 */
function linearRequest(target, want) {
  const wantSubtasks = want.includes('subtasks')
  const declared = ['$id: String!', '$comments: Int!']
  const variables = { id: target, comments: CONTEXT_CAPS.comments }
  if (wantSubtasks) {
    declared.push('$subtasks: Int!', '$subtaskComments: Int!')
    variables.subtasks = CONTEXT_CAPS.subtasks
    variables.subtaskComments = CONTEXT_CAPS.subtaskComments
  }
  const parts = [
    want.includes('parent') ? '    parent { identifier title description }' : '',
    `    comments(first: $comments, orderBy: createdAt) {
      ${COMMENT_FIELDS}
      pageInfo { hasNextPage }
    }`,
    wantSubtasks
      ? `    children(first: $subtasks) {
      nodes {
        identifier
        title
        description
        state { name }
        comments(first: $subtaskComments, orderBy: createdAt) {
          ${COMMENT_FIELDS}
        }
      }
      pageInfo { hasNextPage }
    }`
      : '',
  ].filter(Boolean)
  const query = `query TicketContext(${declared.join(', ')}) {
  issue(id: $id) {
    id
    identifier
${parts.join('\n')}
  }
}`
  return { query, variables }
}

function cut(value, max) {
  return String(value ?? '').slice(0, max)
}

function nodesOf(connection) {
  return Array.isArray(connection?.nodes) ? connection.nodes : []
}

/** A timestamp as one shape, whichever tracker wrote it, or '' when it cannot be read at all. */
function isoOf(value) {
  const when = new Date(String(value ?? ''))
  return Number.isNaN(when.getTime()) ? '' : when.toISOString()
}

/**
 * The test for "written after the last attempt". A comment the desk cannot date is left out
 * when `since` is set: the whole point of the section is that everything in it is new, and an
 * undated comment cannot be promised to be.
 */
function writtenAfter(since) {
  const mark = since ? new Date(String(since)).getTime() : Number.NaN
  if (!Number.isFinite(mark)) return () => true
  return (comment) => {
    const when = new Date(comment.createdAt).getTime()
    return Number.isFinite(when) && when > mark
  }
}

function oldestFirst(comments) {
  return [...comments].sort((left, right) => String(left.createdAt).localeCompare(String(right.createdAt)))
}

/** The shape every answer has, so a caller reads the same fields whether or not it worked. */
function empty({ since = null, reason = '' } = {}) {
  return { ok: false, reason, since: since ?? null, comments: [], subtasks: [], parent: null }
}

async function askLinear(apiKey, { query, variables }, fetchImpl) {
  const response = await fetchImpl(ENDPOINT, {
    method: 'POST',
    headers: { authorization: apiKey, 'content-type': 'application/json' },
    body: JSON.stringify({ query, variables }),
  })
  const result = await response.json().catch(() => ({}))
  if (!response.ok || result?.errors?.length > 0) {
    throw new Error(`Linear context failed: ${result?.errors?.[0]?.message ?? response.status}`)
  }
  return result?.data ?? {}
}

const linearComment = (node, onIdentifier) => ({
  author: cut(node?.user?.name ?? node?.botActor?.name ?? '', NAME_MAX),
  createdAt: isoOf(node?.createdAt),
  body: cut(node?.body, CONTEXT_CAPS.text),
  onIdentifier,
})

async function fromLinear({ target, identifier, apiKey, since, fetchImpl, want }) {
  const data = await askLinear(apiKey, linearRequest(target, want), fetchImpl)
  const issue = data?.issue
  if (!issue) throw new Error(`Linear context failed: there is no ticket ${identifier || target}`)

  const own = String(issue.identifier || identifier || '')
  const notes = []
  const fresh = writtenAfter(since)

  // The newest page was asked for, so what is left over is the older comments.
  if (issue.comments?.pageInfo?.hasNextPage === true) {
    notes.push(`older comments on ${own} were not read`)
  }
  const comments = oldestFirst(nodesOf(issue.comments).map((node) => linearComment(node, own))).filter(fresh)

  // What was not asked for is not reported, whatever the answer happened to carry.
  const children = want.includes('subtasks') ? nodesOf(issue.children) : []
  const kept = children.slice(0, CONTEXT_CAPS.subtasks)
  const over = children.length - kept.length
  if (over > 0) notes.push(`${over} subtask${over === 1 ? '' : 's'} of ${own} were not read`)
  else if (issue.children?.pageInfo?.hasNextPage === true) {
    notes.push(`${own} has more subtasks than the ${CONTEXT_CAPS.subtasks} read here`)
  }
  const subtasks = kept.map((node) => {
    const key = String(node?.identifier ?? '')
    return {
      identifier: key,
      title: cut(node?.title, TITLE_MAX),
      status: cut(node?.state?.name ?? '', NAME_MAX),
      description: cut(node?.description, CONTEXT_CAPS.text),
      comments: oldestFirst(nodesOf(node?.comments).map((child) => linearComment(child, key))).filter(fresh),
    }
  })

  const parent = want.includes('parent') && issue.parent
    ? {
        identifier: String(issue.parent.identifier ?? ''),
        title: cut(issue.parent.title, TITLE_MAX),
        description: cut(issue.parent.description, CONTEXT_CAPS.text),
      }
    : null

  return { ok: true, reason: notes.join('; '), since: since ?? null, comments, subtasks, parent }
}

const jiraComment = (comment, onIdentifier) => ({
  author: cut(comment?.author?.displayName ?? '', NAME_MAX),
  createdAt: isoOf(comment?.created),
  body: cut(adfToText(comment?.body), CONTEXT_CAPS.text),
  onIdentifier,
})

const issuePath = (identifier) => `/rest/api/3/issue/${encodeURIComponent(identifier)}`

/**
 * Jira hands back the first page of a ticket's comments inside the ticket itself. When there are
 * more than that page holds, the newest are what a session needs, so one further request starts
 * where the last `cap` comments begin. That is two requests at most, never a walk through
 * everything a long-running ticket has collected.
 */
async function jiraComments({ auth, identifier, block, ask, fetchImpl, notes }) {
  const held = Array.isArray(block?.comments) ? block.comments : []
  const total = Number.isFinite(Number(block?.total)) ? Number(block.total) : held.length
  if (total > held.length) {
    const startAt = Math.max(0, total - CONTEXT_CAPS.comments)
    try {
      const page = await ask(
        auth,
        'GET',
        `${issuePath(identifier)}/comment?startAt=${startAt}&maxResults=${CONTEXT_CAPS.comments}`,
        undefined,
        fetchImpl
      )
      if (startAt > 0) notes.push(`older comments on ${identifier} were not read`)
      return Array.isArray(page?.comments) ? page.comments : held
    } catch (error) {
      // The request for the ticket itself has already delivered a page of comments, the subtask
      // list and the parent's key. One refusal on a further page — a rate limit is likeliest,
      // since this flow fires a burst — must not cost the session all of that: the same rule
      // that keeps nineteen subtasks when the twentieth cannot be read.
      notes.push(`the newest comments on ${identifier} could not be read: ${error.message}`)
      return held.slice(-CONTEXT_CAPS.comments)
    }
  }
  if (held.length > CONTEXT_CAPS.comments) {
    notes.push(`older comments on ${identifier} were not read`)
    return held.slice(-CONTEXT_CAPS.comments)
  }
  return held
}

async function jiraSubtask({ auth, listed, ask, fetchImpl, notes, fresh }) {
  const key = String(listed?.key ?? '')
  // Whatever the ticket listed, a key that is not one this desk looks up never reaches a path.
  const stub = {
    identifier: key,
    title: cut(listed?.fields?.summary, TITLE_MAX),
    status: cut(listed?.fields?.status?.name ?? '', NAME_MAX),
    description: '',
    comments: [],
  }
  if (!isValidIdentifier(key)) {
    notes.push('a subtask with an unreadable key was skipped')
    return null
  }
  try {
    const full = await ask(
      auth,
      'GET',
      `${issuePath(key)}?fields=summary,status,description,comment`,
      undefined,
      fetchImpl
    )
    const held = Array.isArray(full?.fields?.comment?.comments) ? full.fields.comment.comments : []
    const kept = held.slice(-CONTEXT_CAPS.subtaskComments)
    // Jira embeds one page of a subtask's comments in the subtask itself, and says in `total`
    // how many there really are. lib/prompt.mjs renders what comes back under "Latest
    // comments", so five of sixty with nothing said about it is a session acting on weeks-old
    // news it was told was current. The heading and `reason` have to agree.
    const total = Number(full?.fields?.comment?.total)
    if (Number.isFinite(total) && total > kept.length) {
      notes.push(`only ${kept.length} of the ${total} comments on ${key} were read`)
    }
    return {
      identifier: key,
      title: cut(full?.fields?.summary ?? listed?.fields?.summary, TITLE_MAX),
      status: cut(full?.fields?.status?.name ?? listed?.fields?.status?.name ?? '', NAME_MAX),
      description: cut(adfToText(full?.fields?.description), CONTEXT_CAPS.text),
      comments: oldestFirst(kept.map((comment) => jiraComment(comment, key))).filter(fresh),
    }
  } catch (error) {
    // One subtask the account may not read must not cost the session the other nineteen.
    notes.push(`${key} could not be read: ${error.message}`)
    return stub
  }
}

async function fromJira({ auth, identifier, since, fetchImpl, ask, want, deadline, now }) {
  const notes = []
  const fresh = writtenAfter(since)
  /** Has the whole read spent its budget? Asked before each request that is not the first. */
  const outOfTime = () => now() >= deadline
  // Only the fields this caller wants: `subtasks` and `parent` each cost further requests
  // below, and asking for them in the ticket is what starts that.
  const asked = ['comment', ...CONTEXT_WANTS.filter((name) => name !== 'comments' && want.includes(name))]
  const issue = await ask(
    auth,
    'GET',
    `${issuePath(identifier)}?fields=${asked.join(',')}`,
    undefined,
    fetchImpl
  )
  if (!issue?.key) throw new Error(`Jira context failed: there is no ticket ${identifier}`)
  const fields = issue.fields ?? {}

  const held = await jiraComments({ auth, identifier, block: fields.comment, ask, fetchImpl, notes })
  const comments = oldestFirst(held.map((comment) => jiraComment(comment, identifier))).filter(fresh)

  // What was not asked for is not reported, whatever the answer happened to carry.
  const listed = want.includes('subtasks') && Array.isArray(fields.subtasks) ? fields.subtasks : []
  const kept = listed.slice(0, CONTEXT_CAPS.subtasks)
  const over = listed.length - kept.length
  if (over > 0) notes.push(`${over} subtask${over === 1 ? '' : 's'} of ${identifier} were not read`)
  const subtasks = []
  for (const [index, entry] of kept.entries()) {
    // One request each, so this loop is where a slow Jira is really felt. It stops at the
    // budget with what it has, and says how much of the list it never reached.
    if (outOfTime()) {
      const left = kept.length - index
      notes.push(`${left} subtask${left === 1 ? '' : 's'} of ${identifier} ${left === 1 ? 'was' : 'were'} not read in time`)
      break
    }
    const subtask = await jiraSubtask({ auth, listed: entry, ask, fetchImpl, notes, fresh })
    if (subtask) subtasks.push(subtask)
  }

  // The ticket itself carries only the parent's key and summary. Its description is the reason
  // the work matters, so it is worth one more request; failing to get it is not worth the work.
  let parent = null
  const parentKey = want.includes('parent') ? String(fields.parent?.key ?? '') : ''
  if (parentKey) {
    parent = {
      identifier: parentKey,
      title: cut(fields.parent?.fields?.summary, TITLE_MAX),
      description: '',
    }
    if (isValidIdentifier(parentKey)) {
      if (outOfTime()) notes.push(`${parentKey} was not read in time`)
      else {
        try {
          const full = await ask(auth, 'GET', `${issuePath(parentKey)}?fields=summary,description`, undefined, fetchImpl)
          parent.title = cut(full?.fields?.summary ?? fields.parent?.fields?.summary, TITLE_MAX)
          parent.description = cut(adfToText(full?.fields?.description), CONTEXT_CAPS.text)
        } catch (error) {
          notes.push(`${parentKey} could not be read: ${error.message}`)
        }
      }
    }
  }

  return { ok: true, reason: notes.join('; '), since: since ?? null, comments, subtasks, parent }
}

/**
 * The comments, subtasks and parent of one ticket, from whichever tracker that project's tickets
 * live in. Never throws.
 *
 * `since` is an ISO time: with it, only comments written after it are returned, on the ticket and
 * on its subtasks, and nothing else is filtered or marked — a subtask's status and description
 * are where it stands now, not news. `reason` says what was left out even when `ok` is true, and
 * is the failure when it is false.
 *
 * `want` is what the caller has a use for. It defaults to all of it; a caller that already has
 * the ticket's surroundings in front of the session — the fresh attempt after a failed QA, which
 * is appended to a start prompt built from the same ticket — asks for `['comments']` and the
 * subtask and parent requests are not made at all.
 *
 * Every request carries its own deadline, and the whole read carries one: see CONTEXT_TIMEOUTS.
 */
export async function fetchTicketContext({
  project,
  identifier,
  issueId,
  apiKey,
  jira = null,
  since = null,
  want = CONTEXT_WANTS,
  deps = {},
} = {}) {
  const { fetchImpl = fetch, jiraAsk = realJiraAsk, now = Date.now } = deps
  const key = String(identifier ?? '')
  const known = isValidIdentifier(key)
  const isJira = project?.intake?.kind === 'jira'
  const asked = CONTEXT_WANTS.filter((name) => (Array.isArray(want) ? want : CONTEXT_WANTS).includes(name))
  // One wrapper for both trackers, so no request anywhere in this module can be made without a
  // deadline. A caller that set its own signal keeps it.
  const timed = (url, init = {}) => fetchImpl(url, { ...init, signal: init.signal ?? AbortSignal.timeout(CONTEXT_TIMEOUTS.request) })
  const deadline = now() + CONTEXT_TIMEOUTS.total

  try {
    if (isJira) {
      if (!known) return empty({ since, reason: 'Jira context: that is not an identifier this desk looks up' })
      if (!jira) return empty({ since, reason: 'Jira is not set up on this computer' })
      return await fromJira({
        auth: jira,
        identifier: key,
        since,
        fetchImpl: timed,
        ask: jiraAsk,
        want: asked,
        deadline,
        now,
      })
    }
    const target = known ? key : LINEAR_ID.test(String(issueId ?? '')) ? String(issueId) : ''
    if (!target) return empty({ since, reason: 'Linear context: that is not an identifier this desk looks up' })
    if (!apiKey) return empty({ since, reason: 'there is no Linear API key on this computer' })
    return await fromLinear({ target, identifier: key, apiKey, since, fetchImpl: timed, want: asked })
  } catch (error) {
    return empty({ since, reason: String(error?.message ?? error) })
  }
}
