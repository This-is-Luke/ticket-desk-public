import test from 'node:test'
import assert from 'node:assert/strict'
import {
  adfToText,
  commentOnJiraIssue,
  fetchJiraTicket,
  jiraAuth,
  labelledJql,
  moveJiraIssue,
  searchLabelled,
  textToAdf,
  whoAmI,
} from '../lib/jira.mjs'

const auth = { site: 'https://example.atlassian.net', email: 'owner@example.com', token: 'tok-123' }

/** A fetch that answers from a list of [matcher, reply] pairs and records every call. */
function fakeFetch(routes) {
  const calls = []
  const impl = async (url, init = {}) => {
    calls.push({ url: String(url), init, body: init.body ? JSON.parse(init.body) : undefined })
    for (const [match, reply] of routes) {
      if (match(String(url), init)) {
        const answer = typeof reply === 'function' ? reply(String(url), init, calls.length) : reply
        const status = answer.status ?? 200
        return { ok: status >= 200 && status < 300, status, json: async () => answer.body ?? {} }
      }
    }
    return { ok: false, status: 404, json: async () => ({}) }
  }
  impl.calls = calls
  return impl
}

const issue = (key, extra = {}) => ({
  id: `1${key.split('-')[1]}`,
  key,
  fields: {
    summary: `Title of ${key}`,
    description: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Body.' }] }] },
    created: '2026-11-30T08:00:00.000+0000',
    priority: { name: 'High' },
    reporter: { displayName: 'A Person' },
    ...extra,
  },
})

test('jiraAuth: all three settings or nothing, and only an https site with no path', () => {
  assert.deepEqual(jiraAuth({ jiraSite: 'https://example.atlassian.net/', jiraEmail: 'a@b.c', jiraApiToken: 't' }), {
    site: 'https://example.atlassian.net',
    email: 'a@b.c',
    token: 't',
  })
  assert.equal(jiraAuth({ jiraSite: 'https://example.atlassian.net', jiraEmail: '', jiraApiToken: 't' }), null)
  assert.equal(jiraAuth({}), null)
  for (const site of ['http://example.atlassian.net', 'https://example.atlassian.net/wiki', 'https://user:pw@example.atlassian.net', 'not a url']) {
    assert.throws(() => jiraAuth({ jiraSite: site, jiraEmail: 'a@b.c', jiraApiToken: 't' }), /JIRA_SITE/)
  }
})

test('labelledJql: values are checked and quoted, never passed through', () => {
  assert.equal(
    labelledJql({ projectKey: 'ABC', label: 'desk' }),
    'project = "ABC" AND labels = "desk" AND assignee = currentUser() AND statusCategory != Done ORDER BY created ASC'
  )
  assert.doesNotMatch(labelledJql({ projectKey: 'ABC', label: 'desk', assignee: 'anyone' }), /assignee/)
  for (const bad of [{ projectKey: 'ABC" OR 1=1', label: 'desk' }, { projectKey: 'ABC', label: 'de sk' }, { projectKey: 'ABC', label: 'x"y' }, { projectKey: 'abc', label: 'desk' }, { projectKey: 'ABC', label: 'desk', assignee: 'bob' }]) {
    assert.throws(() => labelledJql(bad), /Jira/)
  }
})

test('adfToText: paragraphs, lists, breaks, code, mentions and links come out as plain text', () => {
  const doc = {
    type: 'doc',
    content: [
      { type: 'heading', content: [{ type: 'text', text: 'Steps' }] },
      { type: 'paragraph', content: [{ type: 'text', text: 'One' }, { type: 'hardBreak' }, { type: 'text', text: 'two ' }, { type: 'mention', attrs: { text: '@Sam' } }] },
      { type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'first' }] }] }, { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'second' }] }] }] },
      { type: 'codeBlock', content: [{ type: 'text', text: 'x = 1' }] },
      { type: 'paragraph', content: [{ type: 'inlineCard', attrs: { url: 'https://example.com/a' } }] },
      { type: 'mediaSingle', content: [{ type: 'media', attrs: { id: 'abc' } }] },
    ],
  }
  assert.equal(adfToText(doc), 'Steps\n\nOne\ntwo @Sam\n\n- first\n- second\n\n```\nx = 1\n```\n\nhttps://example.com/a\n\n[attached file]')
  assert.equal(adfToText(null), '')
  assert.equal(adfToText('already text'), 'already text')
})

test('adfToText: a document nested absurdly deep is cut off, not followed forever', () => {
  let node = { type: 'text', text: 'deep' }
  for (let i = 0; i < 500; i += 1) node = { type: 'paragraph', content: [node] }
  assert.doesNotThrow(() => adfToText({ type: 'doc', content: [node] }))
})

test('textToAdf: one paragraph per blank-line block, line breaks kept, nothing interpreted', () => {
  assert.deepEqual(textToAdf('Hello *there*\nline two\n\nSecond'), {
    type: 'doc',
    version: 1,
    content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'Hello *there*' }, { type: 'hardBreak' }, { type: 'text', text: 'line two' }] },
      { type: 'paragraph', content: [{ type: 'text', text: 'Second' }] },
    ],
  })
  assert.deepEqual(textToAdf('  ').content, [{ type: 'paragraph', content: [{ type: 'text', text: '(empty)' }] }])
})

test('searchLabelled: sends the JQL as data with basic auth, reads every page, oldest first', async () => {
  const fetchImpl = fakeFetch([
    [(url) => url.endsWith('/rest/api/3/search/jql'), (_url, init) => {
      const body = JSON.parse(init.body)
      return body.nextPageToken
        ? { body: { issues: [issue('ABC-1', { created: '2026-11-29T08:00:00.000+0000' })], isLast: true } }
        : { body: { issues: [issue('ABC-2')], nextPageToken: 'p2', isLast: false } }
    }],
  ])
  const found = await searchLabelled(auth, { projectKey: 'ABC', label: 'desk', fetchImpl })
  assert.deepEqual(found.map((t) => t.identifier), ['ABC-1', 'ABC-2'])
  assert.deepEqual(found[1], {
    id: '12',
    identifier: 'ABC-2',
    title: 'Title of ABC-2',
    description: 'Body.',
    url: 'https://example.atlassian.net/browse/ABC-2',
    createdAt: '2026-11-30T08:00:00.000Z',
    priority: 'High',
    creator: 'A Person',
    source: 'Jira',
  })
  const first = fetchImpl.calls[0]
  assert.equal(first.init.method, 'POST')
  assert.equal(first.init.headers.authorization, `Basic ${Buffer.from('owner@example.com:tok-123').toString('base64')}`)
  assert.match(first.body.jql, /^project = "ABC" AND labels = "desk"/)
  assert.equal(fetchImpl.calls[1].body.nextPageToken, 'p2')
})

test('searchLabelled: a ticket outside the project is dropped whatever Jira returned', async () => {
  const fetchImpl = fakeFetch([[() => true, { body: { issues: [issue('ABC-1'), issue('XYZ-9')], isLast: true } }]])
  const found = await searchLabelled(auth, { projectKey: 'ABC', label: 'desk', fetchImpl })
  assert.deepEqual(found.map((t) => t.identifier), ['ABC-1'])
})

test('searchLabelled: more pages than the limit is an error, not a quiet loss', async () => {
  const fetchImpl = fakeFetch([[() => true, { body: { issues: [issue('ABC-1')], nextPageToken: 'again', isLast: false } }]])
  await assert.rejects(searchLabelled(auth, { projectKey: 'ABC', label: 'desk', fetchImpl, maxPages: 3 }), /more than 3 pages/)
})

test('a failed request names the status and Jira\'s own message, and never the token', async () => {
  const fetchImpl = fakeFetch([[() => true, { status: 401, body: { errorMessages: ['You are not authenticated'] } }]])
  await assert.rejects(searchLabelled(auth, { projectKey: 'ABC', label: 'desk', fetchImpl }), (error) => {
    assert.match(error.message, /401/)
    assert.match(error.message, /not authenticated/)
    assert.doesNotMatch(error.message, /tok-123/)
    return true
  })
})

test('fetchJiraTicket: reads one ticket; refuses an identifier it will not look up', async () => {
  const fetchImpl = fakeFetch([[(url) => url.includes('/rest/api/3/issue/ABC-7?'), { body: issue('ABC-7') }]])
  const ticket = await fetchJiraTicket(auth, 'ABC-7', { fetchImpl })
  assert.equal(ticket.identifier, 'ABC-7')
  assert.equal(ticket.description, 'Body.')
  assert.equal(await fetchJiraTicket(auth, '../../etc', { fetchImpl }), null)
  assert.equal(await fetchJiraTicket(null, 'ABC-7', { fetchImpl }), null)
  assert.equal(fetchImpl.calls.length, 1)
})

test('commentOnJiraIssue: posts the text as a document; an id that is not a number is refused', async () => {
  const fetchImpl = fakeFetch([[(url, init) => url.endsWith('/rest/api/3/issue/1007/comment') && init.method === 'POST', { status: 201, body: {} }]])
  await commentOnJiraIssue(auth, { issueId: '1007', body: 'Started.', fetchImpl })
  assert.deepEqual(fetchImpl.calls[0].body, { body: textToAdf('Started.') })
  await assert.rejects(commentOnJiraIssue(auth, { issueId: '1007/../../x', body: 'x', fetchImpl }), /issue id/)
})

test('moveJiraIssue: takes the transition that leads to the named status; says so when there is none', async () => {
  const transitions = { transitions: [{ id: '11', name: 'Begin', to: { name: 'In Progress' } }, { id: '31', name: 'Finish', to: { name: 'Done' } }] }
  const fetchImpl = fakeFetch([
    [(url, init) => url.endsWith('/transitions') && (init.method ?? 'GET') === 'GET', { body: transitions }],
    [(url, init) => url.endsWith('/transitions') && init.method === 'POST', { status: 204 }],
  ])
  assert.deepEqual(await moveJiraIssue(auth, { issueId: '1007', statusName: 'in progress', fetchImpl }), { moved: true, to: 'In Progress' })
  assert.deepEqual(fetchImpl.calls[1].body, { transition: { id: '11' } })
  const none = await moveJiraIssue(auth, { issueId: '1007', statusName: 'Shipped', fetchImpl })
  assert.equal(none.moved, false)
  assert.match(none.reason, /In Progress, Done/)
})

test('whoAmI: the account the token belongs to', async () => {
  const fetchImpl = fakeFetch([[(url) => url.endsWith('/rest/api/3/myself'), { body: { accountId: 'a1', displayName: 'Owner' } }]])
  assert.deepEqual(await whoAmI(auth, { fetchImpl }), { accountId: 'a1', name: 'Owner' })
})
