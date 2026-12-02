import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  createIssue,
  createProject,
  fetchIssueMeta,
  findProject,
  findTeam,
  pickState,
  setIssueState,
} from '../lib/linear-write.mjs'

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

const states = [
  { id: 's-backlog', name: 'Backlog', type: 'backlog', position: 0 },
  { id: 's-todo', name: 'Todo', type: 'unstarted', position: 1 },
  { id: 's-review', name: 'In Review', type: 'started', position: 3 },
  { id: 's-progress', name: 'In Progress', type: 'started', position: 2 },
  { id: 's-done', name: 'Done', type: 'completed', position: 4 },
]

const teamReply = () => ({
  json: {
    data: {
      teams: { nodes: [{ id: 'team-1', key: 'LEO', name: 'Leon', states: { nodes: states } }] },
    },
  },
})

/** The checks every request shares: the endpoint, the bare key, and no value in the query text. */
function assertWellFormed(call, ...userValues) {
  assert.equal(call.url, 'https://api.linear.app/graphql')
  assert.equal(call.options.method, 'POST')
  assert.equal(call.options.headers.authorization, KEY)
  assert.ok(!/bearer/i.test(call.options.headers.authorization))
  for (const value of userValues) {
    assert.ok(!call.body.query.includes(value), `query text must not contain ${value}`)
  }
}

/** Every write and lookup must turn each kind of refusal into an error, never a quiet result. */
function itThrowsOnEveryRefusal(name, run, { successFalse } = {}) {
  it(`${name}: throws on a GraphQL error, a non-2xx and an unreadable body`, async () => {
    await assert.rejects(
      () => run(fakeFetch({ json: { errors: [{ message: 'something broke' }] } })),
      /something broke/
    )
    await assert.rejects(() => run(fakeFetch({ status: 500, json: {} })), /Linear.*500/)
    await assert.rejects(() => run(fakeFetch({ status: 200, json: {} })), /Linear/)
  })

  it(`${name}: a 401, a 403 or a permission error says the key lacks permission`, async () => {
    await assert.rejects(
      () => run(fakeFetch({ status: 401, json: { errors: [{ message: 'Authentication required' }] } })),
      /key lacks permission/
    )
    await assert.rejects(() => run(fakeFetch({ status: 403, json: {} })), /key lacks permission/)
    await assert.rejects(
      () =>
        run(
          fakeFetch({
            json: {
              errors: [{ message: 'Forbidden', extensions: { type: 'forbidden', code: 'FORBIDDEN' } }],
            },
          })
        ),
      /key lacks permission/
    )
    await assert.rejects(
      () => run(fakeFetch({ json: { errors: [{ message: 'You do not have permission to do that' }] } })),
      /key lacks permission/
    )
  })

  it(`${name}: a network failure throws a Linear error`, async () => {
    const fetchImpl = async () => {
      throw new Error('getaddrinfo ENOTFOUND')
    }
    await assert.rejects(() => run(fetchImpl), /Linear.*ENOTFOUND/)
  })

  if (successFalse) {
    it(`${name}: success false throws`, async () => {
      await assert.rejects(() => run(fakeFetch({ json: { data: successFalse } })), /did not confirm/)
    })
  }
}

describe('linear-write: findTeam', () => {
  it('finds the team by key, with its states, through a variable', async () => {
    const fetchImpl = fakeFetch(teamReply())
    const team = await findTeam(KEY, 'LEO', { fetchImpl })

    assert.deepEqual(team, { id: 'team-1', key: 'LEO', name: 'Leon', states })
    const [call] = fetchImpl.calls
    assertWellFormed(call, 'LEO')
    assert.deepEqual(call.body.variables, { key: 'LEO' })
  })

  it('throws, naming the key, when no team has it', async () => {
    const fetchImpl = fakeFetch({ json: { data: { teams: { nodes: [] } } } })
    await assert.rejects(() => findTeam(KEY, 'NOPE', { fetchImpl }), /no team.*NOPE/i)
  })

  it('refuses without a key or a team key, and never calls out', async () => {
    const fetchImpl = fakeFetch()
    await assert.rejects(() => findTeam('', 'LEO', { fetchImpl }), /API key/)
    await assert.rejects(() => findTeam(KEY, '', { fetchImpl }), /team key/)
    assert.equal(fetchImpl.calls.length, 0)
  })

  itThrowsOnEveryRefusal('findTeam', (fetchImpl) => findTeam(KEY, 'LEO', { fetchImpl }))
})

describe('linear-write: findProject', () => {
  const projectReply = (nodes) => ({ json: { data: { projects: { nodes } } } })

  it('finds the project by exact name in that team, through variables', async () => {
    const fetchImpl = fakeFetch(
      projectReply([{ id: 'p-1', name: 'Dawn Maps', url: 'https://linear.app/acme/project/dawn-maps' }])
    )
    const project = await findProject(KEY, { teamId: 'team-1', name: 'Dawn Maps' }, { fetchImpl })

    assert.deepEqual(project, {
      id: 'p-1',
      name: 'Dawn Maps',
      url: 'https://linear.app/acme/project/dawn-maps',
    })
    const [call] = fetchImpl.calls
    assertWellFormed(call, 'Dawn Maps', 'team-1')
    assert.deepEqual(call.body.variables, { name: 'Dawn Maps', teamId: 'team-1' })
  })

  it('returns null rather than throwing when nothing matches', async () => {
    assert.equal(
      await findProject(KEY, { teamId: 'team-1', name: 'Dawn Maps' }, { fetchImpl: fakeFetch(projectReply([])) }),
      null
    )
  })

  it('returns null when the only answers are not that exact name', async () => {
    const fetchImpl = fakeFetch(projectReply([{ id: 'p-2', name: 'dawn maps', url: 'u' }]))
    assert.equal(await findProject(KEY, { teamId: 'team-1', name: 'Dawn Maps' }, { fetchImpl }), null)
  })

  it('refuses without a key, a team id or a name, and never calls out', async () => {
    const fetchImpl = fakeFetch()
    await assert.rejects(() => findProject('', { teamId: 't', name: 'n' }, { fetchImpl }), /API key/)
    await assert.rejects(() => findProject(KEY, { name: 'n' }, { fetchImpl }), /team/)
    await assert.rejects(() => findProject(KEY, { teamId: 't', name: ' ' }, { fetchImpl }), /name/)
    assert.equal(fetchImpl.calls.length, 0)
  })

  itThrowsOnEveryRefusal('findProject', (fetchImpl) =>
    findProject(KEY, { teamId: 'team-1', name: 'Dawn Maps' }, { fetchImpl })
  )
})

describe('linear-write: createProject', () => {
  const created = {
    projectCreate: { success: true, project: { id: 'p-9', name: 'Tide Chart', url: 'https://linear.app/p/9' } },
  }

  it('creates the project in that team, through an input variable', async () => {
    const fetchImpl = fakeFetch({ json: { data: created } })
    const project = await createProject(
      KEY,
      { teamId: 'team-1', name: 'Tide Chart', description: 'Charts of tides' },
      { fetchImpl }
    )

    assert.deepEqual(project, { id: 'p-9', name: 'Tide Chart', url: 'https://linear.app/p/9' })
    const [call] = fetchImpl.calls
    assertWellFormed(call, 'Tide Chart', 'Charts of tides', 'team-1')
    assert.deepEqual(call.body.variables, {
      input: { name: 'Tide Chart', teamIds: ['team-1'], description: 'Charts of tides' },
    })
  })

  it('leaves the description out entirely when there is none', async () => {
    for (const description of [undefined, null]) {
      const fetchImpl = fakeFetch({ json: { data: created } })
      await createProject(KEY, { teamId: 'team-1', name: 'Tide Chart', description }, { fetchImpl })
      assert.deepEqual(fetchImpl.calls[0].body.variables, { input: { name: 'Tide Chart', teamIds: ['team-1'] } })
      assert.ok(!('description' in fetchImpl.calls[0].body.variables.input))
    }
  })

  it('refuses without a key, a team id or a name, and never calls out', async () => {
    const fetchImpl = fakeFetch()
    await assert.rejects(() => createProject('', { teamId: 't', name: 'n' }, { fetchImpl }), /API key/)
    await assert.rejects(() => createProject(KEY, { name: 'n' }, { fetchImpl }), /team/)
    await assert.rejects(() => createProject(KEY, { teamId: 't' }, { fetchImpl }), /name/)
    assert.equal(fetchImpl.calls.length, 0)
  })

  itThrowsOnEveryRefusal(
    'createProject',
    (fetchImpl) => createProject(KEY, { teamId: 'team-1', name: 'Tide Chart' }, { fetchImpl }),
    { successFalse: { projectCreate: { success: false, project: null } } }
  )
})

describe('linear-write: createIssue', () => {
  const created = {
    issueCreate: {
      success: true,
      issue: { id: 'i-1', identifier: 'LEO-12', url: 'https://linear.app/acme/issue/LEO-12' },
    },
  }

  it('creates the issue with every field as a variable', async () => {
    const fetchImpl = fakeFetch({ json: { data: created } })
    const issue = await createIssue(
      KEY,
      { teamId: 'team-1', projectId: 'p-1', title: 'Draw the tides', description: 'All of them', stateId: 's-todo' },
      { fetchImpl }
    )

    assert.deepEqual(issue, { id: 'i-1', identifier: 'LEO-12', url: 'https://linear.app/acme/issue/LEO-12' })
    const [call] = fetchImpl.calls
    assertWellFormed(call, 'Draw the tides', 'All of them', 'p-1', 's-todo', 'team-1')
    assert.deepEqual(call.body.variables, {
      input: {
        teamId: 'team-1',
        projectId: 'p-1',
        title: 'Draw the tides',
        description: 'All of them',
        stateId: 's-todo',
      },
    })
  })

  it('omits a missing project, state or description instead of sending null', async () => {
    for (const absent of [undefined, null]) {
      const fetchImpl = fakeFetch({ json: { data: created } })
      await createIssue(
        KEY,
        { teamId: 'team-1', projectId: absent, title: 'Draw the tides', description: absent, stateId: absent },
        { fetchImpl }
      )
      const { input } = fetchImpl.calls[0].body.variables
      assert.deepEqual(input, { teamId: 'team-1', title: 'Draw the tides' })
      assert.ok(!JSON.stringify(fetchImpl.calls[0].body.variables).includes('null'))
    }
  })

  it('refuses without a key, a team id or a title, and never calls out', async () => {
    const fetchImpl = fakeFetch()
    await assert.rejects(() => createIssue('', { teamId: 't', title: 'x' }, { fetchImpl }), /API key/)
    await assert.rejects(() => createIssue(KEY, { title: 'x' }, { fetchImpl }), /team/)
    await assert.rejects(() => createIssue(KEY, { teamId: 't', title: '' }, { fetchImpl }), /title/)
    assert.equal(fetchImpl.calls.length, 0)
  })

  itThrowsOnEveryRefusal(
    'createIssue',
    (fetchImpl) => createIssue(KEY, { teamId: 'team-1', title: 'Draw the tides' }, { fetchImpl }),
    { successFalse: { issueCreate: { success: false, issue: null } } }
  )
})

describe('linear-write: setIssueState', () => {
  it('moves the issue through variables and returns nothing', async () => {
    const fetchImpl = fakeFetch({ json: { data: { issueUpdate: { success: true } } } })
    const result = await setIssueState(KEY, { issueId: 'i-1', stateId: 's-done' }, { fetchImpl })

    assert.equal(result, undefined)
    const [call] = fetchImpl.calls
    assertWellFormed(call, 'i-1', 's-done')
    assert.deepEqual(call.body.variables, { id: 'i-1', input: { stateId: 's-done' } })
  })

  it('refuses without a key, an issue id or a state id, and never calls out', async () => {
    const fetchImpl = fakeFetch()
    await assert.rejects(() => setIssueState('', { issueId: 'i', stateId: 's' }, { fetchImpl }), /API key/)
    await assert.rejects(() => setIssueState(KEY, { stateId: 's' }, { fetchImpl }), /issue/)
    await assert.rejects(() => setIssueState(KEY, { issueId: 'i' }, { fetchImpl }), /state/)
    assert.equal(fetchImpl.calls.length, 0)
  })

  itThrowsOnEveryRefusal(
    'setIssueState',
    (fetchImpl) => setIssueState(KEY, { issueId: 'i-1', stateId: 's-done' }, { fetchImpl }),
    { successFalse: { issueUpdate: { success: false } } }
  )
})

describe('linear-write: fetchIssueMeta', () => {
  const metaReply = (issue) => ({ json: { data: { issue } } })

  it('reads the team, project and state type of an issue through a variable', async () => {
    const fetchImpl = fakeFetch(
      metaReply({
        id: 'i-1',
        identifier: 'LEO-12',
        team: { key: 'LEO' },
        project: { name: 'Dawn Maps' },
        state: { type: 'started' },
      })
    )
    const meta = await fetchIssueMeta(KEY, 'LEO-12', { fetchImpl })

    assert.deepEqual(meta, {
      id: 'i-1',
      identifier: 'LEO-12',
      teamKey: 'LEO',
      projectName: 'Dawn Maps',
      stateType: 'started',
    })
    const [call] = fetchImpl.calls
    assertWellFormed(call, 'LEO-12')
    assert.deepEqual(call.body.variables, { id: 'LEO-12' })
  })

  it('gives a null project name when the issue is in no project', async () => {
    const fetchImpl = fakeFetch(
      metaReply({ id: 'i-1', identifier: 'LEO-12', team: { key: 'LEO' }, project: null, state: { type: 'backlog' } })
    )
    const meta = await fetchIssueMeta(KEY, 'LEO-12', { fetchImpl })
    assert.equal(meta.projectName, null)
    assert.equal(meta.stateType, 'backlog')
  })

  it('returns null when there is no such issue', async () => {
    assert.equal(await fetchIssueMeta(KEY, 'LEO-404', { fetchImpl: fakeFetch(metaReply(null)) }), null)
    const notFound = fakeFetch({
      json: { data: null, errors: [{ message: 'Entity not found: Issue', extensions: { code: 'INVALID_INPUT' } }] },
    })
    assert.equal(await fetchIssueMeta(KEY, 'LEO-404', { fetchImpl: notFound }), null)
    // The wording the live API uses, seen on 2026-11-28, for an unknown ticket and equally for
    // one in a team the key may not see.
    const live = fakeFetch({ json: { data: null, errors: [{ message: 'Could not find referenced Issue.' }] } })
    assert.equal(await fetchIssueMeta(KEY, 'LEO-404', { fetchImpl: live }), null)
  })

  it('returns null for a malformed identifier and refuses without a key, never calling out', async () => {
    const fetchImpl = fakeFetch()
    assert.equal(await fetchIssueMeta(KEY, 'not a ticket', { fetchImpl }), null)
    assert.equal(await fetchIssueMeta(KEY, '../../etc/passwd', { fetchImpl }), null)
    await assert.rejects(() => fetchIssueMeta('', 'LEO-12', { fetchImpl }), /API key/)
    assert.equal(fetchImpl.calls.length, 0)
  })

  it('fetchIssueMeta: throws on a GraphQL error, a non-2xx and a permission error', async () => {
    await assert.rejects(
      () => fetchIssueMeta(KEY, 'LEO-12', { fetchImpl: fakeFetch({ json: { errors: [{ message: 'boom' }] } }) }),
      /boom/
    )
    await assert.rejects(
      () => fetchIssueMeta(KEY, 'LEO-12', { fetchImpl: fakeFetch({ status: 502, json: {} }) }),
      /Linear.*502/
    )
    await assert.rejects(
      () => fetchIssueMeta(KEY, 'LEO-12', { fetchImpl: fakeFetch({ status: 403, json: {} }) }),
      /key lacks permission/
    )
  })
})

describe('linear-write: pickState', () => {
  it('picks the lowest-position state of that type', () => {
    assert.equal(pickState(states, 'started').id, 's-progress')
    assert.equal(pickState(states, 'completed').id, 's-done')
  })

  it('returns null when the team has no state of that type, or no states at all', () => {
    assert.equal(pickState(states, 'canceled'), null)
    assert.equal(pickState([], 'started'), null)
    assert.equal(pickState(undefined, 'started'), null)
  })

  it('does not reorder the list it was given', () => {
    const copy = states.map((state) => ({ ...state }))
    pickState(copy, 'started')
    assert.deepEqual(copy, states)
  })
})
