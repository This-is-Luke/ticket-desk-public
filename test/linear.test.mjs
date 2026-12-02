import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createComment, fetchNewIssues, fetchTicket } from '../lib/linear.mjs'

const KEY = 'lin_api_fake_key_for_tests'

/** Records every request and answers with the queued bodies, so no test touches the network. */
function fakeFetch(...replies) {
  const calls = []
  const queue = [...replies]
  const impl = async (url, options) => {
    calls.push({ url, options, body: JSON.parse(options.body) })
    const reply = queue.shift() ?? { status: 200, json: {} }
    return {
      ok: reply.status === undefined ? true : reply.status >= 200 && reply.status < 300,
      status: reply.status ?? 200,
      json: async () => reply.json ?? {},
    }
  }
  impl.calls = calls
  return impl
}

const issueNode = (overrides = {}) => ({
  id: 'uuid-1',
  identifier: 'DT-1',
  title: 'One',
  description: 'body',
  url: 'https://linear.app/acme/issue/DT-1',
  createdAt: '2026-11-27T09:00:00.000Z',
  priority: 2,
  priorityLabel: 'High',
  creator: { name: 'Rosa' },
  state: { type: 'started' },
  ...overrides,
})

describe('linear: fetchTicket', () => {
  it('reads the ticket and now also returns its id', async () => {
    const fetchImpl = fakeFetch({
      json: {
        data: {
          issue: {
            id: 'uuid-9',
            identifier: 'DT-9',
            title: 'Tide chart',
            description: 'text',
            url: 'https://linear.app/acme/issue/DT-9',
            creator: { name: 'Rosa' },
          },
        },
      },
    })

    const ticket = await fetchTicket(KEY, 'DT-9', { fetchImpl })

    assert.equal(ticket.id, 'uuid-9')
    assert.equal(ticket.identifier, 'DT-9')
    assert.equal(ticket.creator, 'Rosa')
    assert.equal(ticket.title, 'Tide chart')
  })

  it('sends the key without a Bearer prefix and the identifier as a variable', async () => {
    const fetchImpl = fakeFetch({ json: { data: { issue: issueNode() } } })
    await fetchTicket(KEY, 'DT-1', { fetchImpl })

    const [call] = fetchImpl.calls
    assert.equal(call.url, 'https://api.linear.app/graphql')
    assert.equal(call.options.headers.authorization, KEY)
    assert.equal(call.body.variables.id, 'DT-1')
    assert.ok(!call.body.query.includes('DT-1'))
  })

  it('returns null without a key or with a malformed identifier, and never calls out', async () => {
    const fetchImpl = fakeFetch()
    assert.equal(await fetchTicket('', 'DT-1', { fetchImpl }), null)
    assert.equal(await fetchTicket(KEY, 'not a ticket', { fetchImpl }), null)
    assert.equal(await fetchTicket(KEY, '../../etc/passwd', { fetchImpl }), null)
    assert.equal(fetchImpl.calls.length, 0)
  })

  it('throws when Linear refuses, instead of returning an empty ticket', async () => {
    const fetchImpl = fakeFetch({ status: 401, json: { errors: [{ message: 'not authenticated' }] } })
    await assert.rejects(() => fetchTicket(KEY, 'DT-1', { fetchImpl }), /not authenticated/)
  })
})

describe('linear: fetchNewIssues', () => {
  const args = { teamKey: 'DT', linearProject: 'Dawn Maps', since: '2026-11-27T08:00:00.000Z' }

  it('asks for that team and project with variables, never string interpolation', async () => {
    const fetchImpl = fakeFetch({ json: { data: { issues: { nodes: [] } } } })
    await fetchNewIssues(KEY, { ...args, fetchImpl })

    const [call] = fetchImpl.calls
    assert.equal(call.options.headers.authorization, KEY)
    assert.ok(!call.body.query.includes('Dawn Maps'))
    assert.ok(!call.body.query.includes('"DT"'))
    const variables = JSON.stringify(call.body.variables)
    assert.ok(variables.includes('Dawn Maps'))
    assert.ok(variables.includes('DT'))
    assert.ok(variables.includes('2026-11-27T08:00:00.000Z'))
  })

  it('returns open issues oldest first, with the priority label', async () => {
    const fetchImpl = fakeFetch({
      json: {
        data: {
          issues: {
            nodes: [
              issueNode({ id: 'b', identifier: 'DT-2', createdAt: '2026-11-27T10:00:00.000Z' }),
              issueNode({ id: 'a', identifier: 'DT-1', createdAt: '2026-11-27T09:00:00.000Z' }),
            ],
          },
        },
      },
    })

    const issues = await fetchNewIssues(KEY, { ...args, fetchImpl })

    assert.deepEqual(
      issues.map((issue) => issue.identifier),
      ['DT-1', 'DT-2']
    )
    assert.equal(issues[0].priority, 'High')
    assert.equal(issues[0].creator, 'Rosa')
    assert.equal(issues[0].id, 'a')
  })

  it('drops finished work and leaves no priority when the ticket has none', async () => {
    const fetchImpl = fakeFetch({
      json: {
        data: {
          issues: {
            nodes: [
              issueNode({ id: 'done', state: { type: 'completed' } }),
              issueNode({ id: 'gone', state: { type: 'canceled' } }),
              issueNode({ id: 'open', priority: 0, priorityLabel: 'No priority' }),
            ],
          },
        },
      },
    })

    const issues = await fetchNewIssues(KEY, { ...args, fetchImpl })

    assert.deepEqual(
      issues.map((issue) => issue.id),
      ['open']
    )
    assert.equal(issues[0].priority, '')
  })

  const page = (ids, pageInfo) => ({
    json: {
      data: {
        issues: {
          // One hour per letter, so the oldest-first order is the alphabet across all pages.
          nodes: ids.map((id) => issueNode({ id, createdAt: `2026-11-27T1${'abcdefghij'.indexOf(id)}:00:00.000Z` })),
          pageInfo,
        },
      },
    },
  })

  it('reads every page, so a burst of tickets is not quietly cut off at one page', async () => {
    const fetchImpl = fakeFetch(
      page(['a', 'b'], { hasNextPage: true, endCursor: 'cursor-1' }),
      page(['c'], { hasNextPage: false, endCursor: null })
    )

    const issues = await fetchNewIssues(KEY, { ...args, limit: 2, fetchImpl })

    assert.deepEqual(
      issues.map((issue) => issue.id),
      ['a', 'b', 'c']
    )
    assert.equal(fetchImpl.calls.length, 2)
    assert.equal(fetchImpl.calls[0].body.variables.after, null)
    assert.equal(fetchImpl.calls[1].body.variables.after, 'cursor-1')
  })

  it('refuses, rather than losing tickets, when there are more pages than it will read', async () => {
    const endless = Array.from({ length: 60 }, () => page(['x'], { hasNextPage: true, endCursor: 'more' }))
    await assert.rejects(
      () => fetchNewIssues(KEY, { ...args, limit: 1, fetchImpl: fakeFetch(...endless) }),
      /too many new tickets/i
    )
  })

  it('throws on a GraphQL error, an HTTP error and a missing key', async () => {
    await assert.rejects(
      () =>
        fetchNewIssues(KEY, {
          ...args,
          fetchImpl: fakeFetch({ json: { errors: [{ message: 'bad filter' }] } }),
        }),
      /bad filter/
    )
    await assert.rejects(
      () => fetchNewIssues(KEY, { ...args, fetchImpl: fakeFetch({ status: 500, json: {} }) }),
      /Linear/
    )
    const fetchImpl = fakeFetch()
    await assert.rejects(() => fetchNewIssues('', { ...args, fetchImpl }), /key/i)
    assert.equal(fetchImpl.calls.length, 0)
  })
})

describe('linear: createComment', () => {
  it('posts the comment through the mutation with variables', async () => {
    const fetchImpl = fakeFetch({ json: { data: { commentCreate: { success: true } } } })
    await createComment(KEY, { issueId: 'uuid-1', body: 'Work has started.', fetchImpl })

    const [call] = fetchImpl.calls
    assert.equal(call.options.headers.authorization, KEY)
    assert.ok(!call.body.query.includes('Work has started.'))
    assert.equal(call.body.variables.input.issueId, 'uuid-1')
    assert.equal(call.body.variables.input.body, 'Work has started.')
  })

  it('throws when Linear reports failure rather than reporting success', async () => {
    await assert.rejects(
      () =>
        createComment(KEY, {
          issueId: 'uuid-1',
          body: 'x',
          fetchImpl: fakeFetch({ json: { data: { commentCreate: { success: false } } } }),
        }),
      /comment/i
    )
    await assert.rejects(
      () =>
        createComment(KEY, {
          issueId: 'uuid-1',
          body: 'x',
          fetchImpl: fakeFetch({ json: { errors: [{ message: 'no access' }] } }),
        }),
      /no access/
    )
    await assert.rejects(
      () => createComment(KEY, { issueId: '', body: 'x', fetchImpl: fakeFetch() }),
      /issue/i
    )
  })
})
