import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { CONTEXT_CAPS, CONTEXT_TIMEOUTS, fetchTicketContext } from '../lib/ticket-context.mjs'

const KEY = 'lin_api_fake_key_for_tests'
const JIRA = { site: 'https://example.atlassian.net', email: 'owner@example.com', token: 'tok-123' }

const LINEAR_PROJECT = {
  id: 'acme-site',
  name: 'Acme Site',
  intake: { kind: 'poll', teamKey: 'PROJ', linearProject: 'Acme Site' },
}
const JIRA_PROJECT = {
  id: 'acme-site',
  name: 'Acme Site',
  intake: { kind: 'jira', projectKey: 'PROJ', label: 'desk' },
}

/** A fetch that answers from a queue of bodies and records every call. No test touches a network. */
function fakeLinear(...replies) {
  const calls = []
  const queue = [...replies]
  const impl = async (url, options) => {
    calls.push({ url: String(url), options, body: JSON.parse(options.body) })
    const reply = queue.shift() ?? { json: {} }
    const status = reply.status ?? 200
    return { ok: status >= 200 && status < 300, status, json: async () => reply.json ?? {} }
  }
  impl.calls = calls
  return impl
}

/** A fetch that answers from [matcher, reply] pairs, like test/jira.test.mjs does. */
function fakeJira(routes) {
  const calls = []
  const impl = async (url, init = {}) => {
    calls.push({ url: String(url), init })
    for (const [match, reply] of routes) {
      if (match(String(url))) {
        const answer = typeof reply === 'function' ? reply(String(url)) : reply
        const status = answer.status ?? 200
        return { ok: status >= 200 && status < 300, status, json: async () => answer.body ?? {} }
      }
    }
    return { ok: false, status: 404, json: async () => ({ errorMessages: ['no such route'] }) }
  }
  impl.calls = calls
  return impl
}

const linearComment = (overrides = {}) => ({
  id: 'c1',
  createdAt: '2026-11-30T09:00:00.000Z',
  body: 'The header is still wrong on mobile.',
  user: { name: 'First Reporter' },
  ...overrides,
})

const doc = (text) => ({
  type: 'doc',
  version: 1,
  content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
})

const jiraComment = (text, created, author = 'First Reporter') => ({
  id: '900',
  author: { displayName: author },
  created,
  body: doc(text),
})

describe('ticket context: Linear', () => {
  const answer = (overrides = {}) => ({
    json: {
      data: {
        issue: {
          id: 'uuid-12',
          identifier: 'PROJ-12',
          parent: { identifier: 'PROJ-1', title: 'The rebuild', description: 'Everything under here.' },
          comments: {
            nodes: [linearComment(), linearComment({ id: 'c2', createdAt: '2026-11-30T10:00:00.000Z', body: 'Agreed.' })],
            pageInfo: { hasPreviousPage: false, hasNextPage: false },
          },
          children: {
            nodes: [
              {
                identifier: 'PROJ-13',
                title: 'Fix the header',
                description: 'It wraps at 320px.',
                state: { name: 'In Progress' },
                comments: { nodes: [linearComment({ id: 'c3', body: 'Started on this.' })] },
              },
            ],
            pageInfo: { hasNextPage: false },
          },
          ...overrides,
        },
      },
    },
  })

  it('reads comments, subtasks and the parent, with every value as a GraphQL variable', async () => {
    const fetchImpl = fakeLinear(answer())

    const context = await fetchTicketContext({
      project: LINEAR_PROJECT,
      identifier: 'PROJ-12',
      apiKey: KEY,
      deps: { fetchImpl },
    })

    assert.equal(context.ok, true)
    assert.deepEqual(
      context.comments.map((comment) => [comment.author, comment.body, comment.onIdentifier]),
      [
        ['First Reporter', 'The header is still wrong on mobile.', 'PROJ-12'],
        ['First Reporter', 'Agreed.', 'PROJ-12'],
      ]
    )
    assert.equal(context.comments[0].createdAt, '2026-11-30T09:00:00.000Z')
    assert.deepEqual(context.subtasks.map((task) => [task.identifier, task.status, task.title]), [
      ['PROJ-13', 'In Progress', 'Fix the header'],
    ])
    assert.equal(context.subtasks[0].description, 'It wraps at 320px.')
    assert.deepEqual(context.subtasks[0].comments.map((comment) => comment.onIdentifier), ['PROJ-13'])
    assert.deepEqual(context.parent, {
      identifier: 'PROJ-1',
      title: 'The rebuild',
      description: 'Everything under here.',
    })

    // The ticket is a value, never query text: that is the one rule every Linear call here keeps.
    const [call] = fetchImpl.calls
    assert.equal(call.body.variables.id, 'PROJ-12')
    assert.equal(call.body.query.includes('PROJ-12'), false)
    assert.equal(call.options.headers.authorization, KEY)
  })

  it('asks for the newest comments and says when older ones were left behind', async () => {
    const fetchImpl = fakeLinear(
      answer({
        comments: {
          nodes: [linearComment()],
          pageInfo: { hasPreviousPage: false, hasNextPage: true },
        },
      })
    )

    const context = await fetchTicketContext({
      project: LINEAR_PROJECT,
      identifier: 'PROJ-12',
      apiKey: KEY,
      deps: { fetchImpl },
    })

    assert.equal(context.ok, true)
    assert.match(context.reason, /older comments/i)
    // Linear returns a connection newest first, so the first page of it is the newest comments
    // and `hasNextPage` is what says older ones exist. The order is pinned in the query rather
    // than taken on trust, because the default sorts by when a comment was last edited.
    assert.equal(fetchImpl.calls[0].body.variables.comments, CONTEXT_CAPS.comments)
    assert.match(fetchImpl.calls[0].body.query, /comments\(first:\s*\$comments,\s*orderBy:\s*createdAt\)/)
    assert.match(fetchImpl.calls[0].body.query, /pageInfo \{ hasNextPage \}/)
    assert.equal(/last:/.test(fetchImpl.calls[0].body.query), false, 'nothing is read from the tail of a connection')
  })

  it('reads a subtask’s comments the same way round, newest page first', async () => {
    const fetchImpl = fakeLinear(answer())
    await fetchTicketContext({ project: LINEAR_PROJECT, identifier: 'PROJ-12', apiKey: KEY, deps: { fetchImpl } })
    assert.match(fetchImpl.calls[0].body.query, /comments\(first:\s*\$subtaskComments,\s*orderBy:\s*createdAt\)/)
  })

  it('gives every request a deadline, so a slow tracker cannot hold a session’s start', async () => {
    const fetchImpl = fakeLinear(answer())
    await fetchTicketContext({ project: LINEAR_PROJECT, identifier: 'PROJ-12', apiKey: KEY, deps: { fetchImpl } })
    const { signal } = fetchImpl.calls[0].options
    assert.ok(signal, 'the request carries an abort signal')
    assert.equal(typeof signal.aborted, 'boolean')
    assert.ok(CONTEXT_TIMEOUTS.request > 0 && CONTEXT_TIMEOUTS.total >= CONTEXT_TIMEOUTS.request)
  })

  it('asks for the comments alone when that is all the caller wants', async () => {
    // The fresh attempt after a failed QA is appended to a start prompt built from the same
    // ticket moments earlier, so the parent and the subtask list are already in front of the
    // session. Reading them again would be requests made to be thrown away.
    const fetchImpl = fakeLinear(answer())

    const context = await fetchTicketContext({
      project: LINEAR_PROJECT,
      identifier: 'PROJ-12',
      apiKey: KEY,
      want: ['comments'],
      deps: { fetchImpl },
    })

    assert.equal(context.ok, true)
    assert.equal(context.comments.length, 2)
    assert.deepEqual(context.subtasks, [])
    assert.equal(context.parent, null)
    const { query } = fetchImpl.calls[0].body
    assert.equal(query.includes('children('), false, 'the subtasks are not asked for')
    assert.equal(query.includes('parent {'), false, 'the parent is not asked for')
  })

  it('caps the subtasks it reads and says how many it did not', async () => {
    const children = Array.from({ length: CONTEXT_CAPS.subtasks + 3 }, (unused, index) => ({
      identifier: `PROJ-${100 + index}`,
      title: `Task ${index}`,
      description: '',
      state: { name: 'Todo' },
      comments: { nodes: [] },
    }))
    const fetchImpl = fakeLinear(answer({ children: { nodes: children, pageInfo: { hasNextPage: true } } }))

    const context = await fetchTicketContext({
      project: LINEAR_PROJECT,
      identifier: 'PROJ-12',
      apiKey: KEY,
      deps: { fetchImpl },
    })

    assert.equal(context.subtasks.length, CONTEXT_CAPS.subtasks)
    assert.match(context.reason, /subtask/i)
  })

  it('cuts every description and every comment to the cap a card uses', async () => {
    const long = 'x'.repeat(CONTEXT_CAPS.text + 500)
    const fetchImpl = fakeLinear(
      answer({
        parent: { identifier: 'PROJ-1', title: 'The rebuild', description: long },
        comments: { nodes: [linearComment({ body: long })], pageInfo: {} },
        children: {
          nodes: [
            {
              identifier: 'PROJ-13',
              title: 'Fix the header',
              description: long,
              state: { name: 'Todo' },
              comments: { nodes: [linearComment({ body: long })] },
            },
          ],
          pageInfo: {},
        },
      })
    )

    const context = await fetchTicketContext({
      project: LINEAR_PROJECT,
      identifier: 'PROJ-12',
      apiKey: KEY,
      deps: { fetchImpl },
    })

    assert.equal(context.comments[0].body.length, CONTEXT_CAPS.text)
    assert.equal(context.subtasks[0].description.length, CONTEXT_CAPS.text)
    assert.equal(context.subtasks[0].comments[0].body.length, CONTEXT_CAPS.text)
    assert.equal(context.parent.description.length, CONTEXT_CAPS.text)
  })

  it('keeps only the comments written after `since`, and marks nothing else', async () => {
    const fetchImpl = fakeLinear(
      answer({
        comments: {
          nodes: [
            linearComment({ id: 'old', createdAt: '2026-11-29T09:00:00.000Z', body: 'Before.' }),
            linearComment({ id: 'same', createdAt: '2026-11-30T09:00:00.000Z', body: 'On the line.' }),
            linearComment({ id: 'new', createdAt: '2026-11-30T11:00:00.000Z', body: 'After.' }),
          ],
          pageInfo: {},
        },
      })
    )

    const context = await fetchTicketContext({
      project: LINEAR_PROJECT,
      identifier: 'PROJ-12',
      apiKey: KEY,
      since: '2026-11-30T09:00:00.000Z',
      deps: { fetchImpl },
    })

    assert.deepEqual(context.comments.map((comment) => comment.body), ['After.'])
    assert.equal(context.since, '2026-11-30T09:00:00.000Z')
    assert.equal(context.subtasks.length, 1, 'subtasks are not filtered by `since`')
    assert.ok(context.parent, 'the parent is not filtered by `since`')
  })

  it('answers rather than throws when Linear refuses, and carries no context', async () => {
    const fetchImpl = fakeLinear({ status: 401, json: { errors: [{ message: 'not authorised' }] } })

    const context = await fetchTicketContext({
      project: LINEAR_PROJECT,
      identifier: 'PROJ-12',
      apiKey: KEY,
      deps: { fetchImpl },
    })

    assert.equal(context.ok, false)
    assert.match(context.reason, /not authorised|Linear/i)
    assert.deepEqual(context.comments, [])
    assert.deepEqual(context.subtasks, [])
    assert.equal(context.parent, null)
  })

  it('makes no request at all without a key, or for an identifier it will not look up', async () => {
    const fetchImpl = fakeLinear()

    const noKey = await fetchTicketContext({ project: LINEAR_PROJECT, identifier: 'PROJ-12', apiKey: '', deps: { fetchImpl } })
    const bad = await fetchTicketContext({ project: LINEAR_PROJECT, identifier: '../../etc', apiKey: KEY, deps: { fetchImpl } })

    assert.equal(noKey.ok, false)
    assert.equal(bad.ok, false)
    assert.match(bad.reason, /identifier/i)
    assert.equal(fetchImpl.calls.length, 0)
  })
})

describe('ticket context: Jira', () => {
  const issueBody = (extra = {}) => ({
    id: '1012',
    key: 'PROJ-12',
    fields: {
      comment: {
        comments: [jiraComment('The header is still wrong on mobile.', '2026-11-30T09:00:00.000+0000')],
        total: 1,
        maxResults: 50,
        startAt: 0,
      },
      subtasks: [{ key: 'PROJ-13', fields: { summary: 'Fix the header', status: { name: 'In Progress' } } }],
      parent: { key: 'PROJ-1', fields: { summary: 'The rebuild' } },
      ...extra,
    },
  })

  const subtaskBody = (key) => ({
    id: '1013',
    key,
    fields: {
      summary: 'Fix the header',
      status: { name: 'In Progress' },
      description: doc('It wraps at 320px.'),
      comment: { comments: [jiraComment('Started on this.', '2026-11-30T10:00:00.000+0000')], total: 1 },
    },
  })

  const routes = (extra = []) => [
    ...extra,
    [(url) => url.includes('/issue/PROJ-12?'), { body: issueBody() }],
    [(url) => url.includes('/issue/PROJ-1?'), { body: { key: 'PROJ-1', fields: { summary: 'The rebuild', description: doc('Everything under here.') } } }],
    [(url) => url.includes('/issue/PROJ-13?'), { body: subtaskBody('PROJ-13') }],
  ]

  it('reads the comment, subtasks and parent fields, and each subtask in turn', async () => {
    const fetchImpl = fakeJira(routes())

    const context = await fetchTicketContext({
      project: JIRA_PROJECT,
      identifier: 'PROJ-12',
      jira: JIRA,
      deps: { fetchImpl },
    })

    assert.equal(context.ok, true)
    assert.deepEqual(context.comments.map((comment) => [comment.author, comment.body, comment.onIdentifier]), [
      ['First Reporter', 'The header is still wrong on mobile.', 'PROJ-12'],
    ])
    assert.equal(context.comments[0].createdAt, '2026-11-30T09:00:00.000Z')
    assert.deepEqual(context.subtasks.map((task) => [task.identifier, task.status, task.title, task.description]), [
      ['PROJ-13', 'In Progress', 'Fix the header', 'It wraps at 320px.'],
    ])
    assert.deepEqual(context.subtasks[0].comments.map((comment) => comment.body), ['Started on this.'])
    assert.deepEqual(context.parent, {
      identifier: 'PROJ-1',
      title: 'The rebuild',
      description: 'Everything under here.',
    })

    const first = fetchImpl.calls[0]
    assert.match(first.url, /\/rest\/api\/3\/issue\/PROJ-12\?fields=comment,subtasks,parent$/)
    assert.match(first.init.headers.authorization, /^Basic /)
  })

  it('reads the newest page of comments when the ticket has more than it is given', async () => {
    const many = {
      comment: { comments: [jiraComment('Oldest.', '2026-11-01T09:00:00.000+0000')], total: 120, maxResults: 50, startAt: 0 },
    }
    const page = []
    const fetchImpl = fakeJira(
      routes([
        [(url) => url.includes('/issue/PROJ-12/comment'), (url) => {
          page.push(url)
          return { body: { comments: [jiraComment('Newest.', '2026-11-30T12:00:00.000+0000')], total: 120 } }
        }],
        [(url) => url.includes('/issue/PROJ-12?'), { body: { ...issueBody(), fields: { ...issueBody().fields, ...many } }}],
      ])
    )

    const context = await fetchTicketContext({
      project: JIRA_PROJECT,
      identifier: 'PROJ-12',
      jira: JIRA,
      deps: { fetchImpl },
    })

    assert.deepEqual(context.comments.map((comment) => comment.body), ['Newest.'])
    assert.equal(page.length, 1)
    assert.match(page[0], new RegExp(`startAt=${120 - CONTEXT_CAPS.comments}&maxResults=${CONTEXT_CAPS.comments}`))
    assert.match(context.reason, /older comments/i)
  })

  it('keeps the subtasks and the parent when a further page of comments cannot be read', async () => {
    // The ticket request has already delivered the subtask list and the parent key by the time
    // the second page of comments is asked for. A burst of requests is exactly what earns a
    // rate-limit refusal, and losing everything to it would break this module's own rule that
    // one thing the account may not read must not cost the session the rest.
    const many = {
      comment: { comments: [jiraComment('Oldest.', '2026-11-01T09:00:00.000+0000')], total: 120, maxResults: 50, startAt: 0 },
    }
    const fetchImpl = fakeJira(
      routes([
        [(url) => url.includes('/issue/PROJ-12/comment'), { status: 429, body: { errorMessages: ['too many requests'] } }],
        [(url) => url.includes('/issue/PROJ-12?'), { body: { ...issueBody(), fields: { ...issueBody().fields, ...many } } }],
      ])
    )

    const context = await fetchTicketContext({
      project: JIRA_PROJECT,
      identifier: 'PROJ-12',
      jira: JIRA,
      deps: { fetchImpl },
    })

    assert.equal(context.ok, true)
    assert.deepEqual(context.comments.map((comment) => comment.body), ['Oldest.'], 'the page it was given is kept')
    assert.equal(context.subtasks.length, 1)
    assert.ok(context.parent, 'the parent survives a failed page of comments')
    assert.match(context.reason, /comments on PROJ-12 could not be read/i)
  })

  it('says when a subtask has more comments than the ticket carried', async () => {
    // lib/prompt.mjs renders these under "Latest comments". Five of sixty, with nothing saying
    // so, is a session acting on weeks-old news it was told was current.
    const fetchImpl = fakeJira(
      routes([
        [(url) => url.includes('/issue/PROJ-13?'), {
          body: {
            key: 'PROJ-13',
            fields: {
              summary: 'Fix the header',
              status: { name: 'In Progress' },
              description: doc('It wraps at 320px.'),
              comment: {
                comments: Array.from({ length: 6 }, (unused, index) =>
                  jiraComment(`Note ${index}.`, `2026-11-2${index}T10:00:00.000+0000`)
                ),
                total: 60,
              },
            },
          },
        }],
      ])
    )

    const context = await fetchTicketContext({
      project: JIRA_PROJECT,
      identifier: 'PROJ-12',
      jira: JIRA,
      deps: { fetchImpl },
    })

    assert.equal(context.subtasks[0].comments.length, CONTEXT_CAPS.subtaskComments)
    assert.match(context.reason, /PROJ-13/)
    assert.match(context.reason, /60/)
  })

  it('stops when the whole read has taken its budget, and names what it did not reach', async () => {
    // Up to twenty-three requests go into one Jira read, none of which the session can see. The
    // card already says the work has started, so an unbounded wait is a thread saying nothing
    // while a session that was never started looks as though it is running.
    const subtasks = Array.from({ length: 3 }, (unused, index) => ({
      key: `PROJ-${300 + index}`,
      fields: { summary: `Task ${index}`, status: { name: 'Todo' } },
    }))
    const asked = []
    let clock = 0
    const routed = fakeJira([
      [(url) => /\/issue\/PROJ-3\d\d\?/.test(url), (url) => {
        asked.push(url)
        return { body: { key: url.match(/PROJ-\d+/)[0], fields: { summary: 'Task', status: { name: 'Todo' }, description: null, comment: { comments: [], total: 0 } } } }
      }],
      [(url) => url.includes('/issue/PROJ-12?'), { body: { ...issueBody(), fields: { ...issueBody().fields, subtasks } } }],
      [(url) => url.includes('/issue/PROJ-1?'), { body: { key: 'PROJ-1', fields: { summary: 'The rebuild', description: doc('Everything under here.') } } }],
    ])
    // Each request costs half the budget, so the second subtask is already out of time.
    const fetchImpl = async (url, init) => {
      clock += CONTEXT_TIMEOUTS.total / 2
      return routed(url, init)
    }
    fetchImpl.calls = routed.calls

    const context = await fetchTicketContext({
      project: JIRA_PROJECT,
      identifier: 'PROJ-12',
      jira: JIRA,
      deps: { fetchImpl, now: () => clock },
    })

    assert.equal(context.ok, true)
    assert.equal(asked.length, 1, 'it stops rather than walking the rest of the list')
    assert.equal(context.subtasks.length, 1)
    assert.match(context.reason, /not read in time/i)
    assert.equal(context.parent?.description, '', 'the parent is named but not read again')
  })

  it('gives every Jira request a deadline of its own', async () => {
    const fetchImpl = fakeJira(routes())
    await fetchTicketContext({ project: JIRA_PROJECT, identifier: 'PROJ-12', jira: JIRA, deps: { fetchImpl } })
    for (const call of fetchImpl.calls) {
      assert.ok(call.init.signal, `${call.url} must carry an abort signal`)
    }
  })

  it('asks for the comments alone when that is all the caller wants', async () => {
    const fetchImpl = fakeJira(routes())

    const context = await fetchTicketContext({
      project: JIRA_PROJECT,
      identifier: 'PROJ-12',
      jira: JIRA,
      want: ['comments'],
      deps: { fetchImpl },
    })

    assert.equal(context.ok, true)
    assert.equal(context.comments.length, 1)
    assert.deepEqual(context.subtasks, [])
    assert.equal(context.parent, null)
    assert.equal(fetchImpl.calls.length, 1, 'one request: the ticket itself')
    assert.match(fetchImpl.calls[0].url, /fields=comment$/)
  })

  it('reads at most the subtask cap and says how many it left', async () => {
    const subtasks = Array.from({ length: CONTEXT_CAPS.subtasks + 2 }, (unused, index) => ({
      key: `PROJ-${200 + index}`,
      fields: { summary: `Task ${index}`, status: { name: 'Todo' } },
    }))
    const asked = []
    const fetchImpl = fakeJira([
      [(url) => /\/issue\/PROJ-2\d\d\?/.test(url), (url) => {
        asked.push(url)
        return { body: { key: url.match(/PROJ-\d+/)[0], fields: { summary: 'Task', status: { name: 'Todo' }, description: null, comment: { comments: [], total: 0 } } } }
      }],
      [(url) => url.includes('/issue/PROJ-12?'), { body: { ...issueBody(), fields: { ...issueBody().fields, subtasks, parent: undefined } } }],
    ])

    const context = await fetchTicketContext({
      project: JIRA_PROJECT,
      identifier: 'PROJ-12',
      jira: JIRA,
      deps: { fetchImpl },
    })

    assert.equal(context.subtasks.length, CONTEXT_CAPS.subtasks)
    assert.equal(asked.length, CONTEXT_CAPS.subtasks)
    assert.match(context.reason, /2 subtask/i)
    assert.equal(context.parent, null)
  })

  it('keeps the subtasks it could read when one of them cannot be read', async () => {
    const fetchImpl = fakeJira([
      [(url) => url.includes('/issue/PROJ-13?'), { status: 403, body: { errorMessages: ['no permission'] } }],
      ...routes(),
    ])

    const context = await fetchTicketContext({
      project: JIRA_PROJECT,
      identifier: 'PROJ-12',
      jira: JIRA,
      deps: { fetchImpl },
    })

    assert.equal(context.ok, true)
    assert.equal(context.subtasks.length, 1)
    assert.equal(context.subtasks[0].identifier, 'PROJ-13')
    assert.equal(context.subtasks[0].description, '', 'the summary and status came from the parent ticket')
    assert.match(context.reason, /PROJ-13/)
  })

  it('answers rather than throws when the ticket itself cannot be read', async () => {
    const fetchImpl = fakeJira([[() => true, { status: 404, body: { errorMessages: ['Issue does not exist'] } }]])

    const context = await fetchTicketContext({
      project: JIRA_PROJECT,
      identifier: 'PROJ-12',
      jira: JIRA,
      deps: { fetchImpl },
    })

    assert.equal(context.ok, false)
    assert.match(context.reason, /Jira/i)
    assert.deepEqual(context.subtasks, [])
  })

  it('makes no request when Jira is not set up on this computer', async () => {
    const fetchImpl = fakeJira([])

    const context = await fetchTicketContext({
      project: JIRA_PROJECT,
      identifier: 'PROJ-12',
      jira: null,
      deps: { fetchImpl },
    })

    assert.equal(context.ok, false)
    assert.match(context.reason, /Jira/i)
    assert.equal(fetchImpl.calls.length, 0)
  })

  it('keeps only the comments written after `since`, on the ticket and on its subtasks', async () => {
    const fetchImpl = fakeJira(
      routes([
        [(url) => url.includes('/issue/PROJ-13?'), {
          body: {
            key: 'PROJ-13',
            fields: {
              summary: 'Fix the header',
              status: { name: 'In Progress' },
              description: doc('It wraps at 320px.'),
              comment: {
                comments: [
                  jiraComment('Subtask, before.', '2026-11-29T10:00:00.000+0000'),
                  jiraComment('Subtask, after.', '2026-11-30T10:00:00.000+0000'),
                ],
                total: 2,
              },
            },
          },
        }],
        [(url) => url.includes('/issue/PROJ-12?'), {
          body: {
            ...issueBody(),
            fields: {
              ...issueBody().fields,
              comment: {
                comments: [
                  jiraComment('Before.', '2026-11-29T09:00:00.000+0000'),
                  jiraComment('After.', '2026-11-30T12:00:00.000+0000'),
                ],
                total: 2,
                maxResults: 50,
                startAt: 0,
              },
            },
          },
        }],
      ])
    )

    const context = await fetchTicketContext({
      project: JIRA_PROJECT,
      identifier: 'PROJ-12',
      jira: JIRA,
      since: '2026-11-30T09:00:00.000Z',
      deps: { fetchImpl },
    })

    assert.deepEqual(context.comments.map((comment) => comment.body), ['After.'])
    assert.deepEqual(context.subtasks[0].comments.map((comment) => comment.body), ['Subtask, after.'])
  })
})
