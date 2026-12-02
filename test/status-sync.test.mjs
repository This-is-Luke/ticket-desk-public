import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { syncTicketStatus } from '../lib/status-sync.mjs'

const KEY = 'lin_api_fake_key_for_tests'

const STATES = [
  { id: 's-todo', name: 'Todo', type: 'unstarted', position: 1 },
  { id: 's-review', name: 'In Review', type: 'started', position: 3 },
  { id: 's-progress', name: 'In Progress', type: 'started', position: 2 },
  { id: 's-done', name: 'Done', type: 'completed', position: 4 },
]

const project = { id: 'dawn-maps', name: 'Dawn Maps' }
const session = { identifier: 'LEO-12', issueId: 'issue-uuid-12' }

/** Fake Linear functions that record every call; the fetchImpl must never be used directly. */
function fakeDeps({ states = STATES, findTeamError, setError } = {}) {
  const calls = { findTeam: [], setIssueState: [] }
  const fetchImpl = async () => {
    throw new Error('status-sync must go through the injected Linear functions')
  }
  return {
    calls,
    deps: {
      fetchImpl,
      cache: new Map(),
      async findTeam(apiKey, teamKey, options) {
        calls.findTeam.push({ apiKey, teamKey, options })
        if (findTeamError) throw findTeamError
        return { id: `team-${teamKey}`, key: teamKey, name: teamKey, states }
      },
      async setIssueState(apiKey, args, options) {
        calls.setIssueState.push({ apiKey, args, options })
        if (setError) throw setError
      },
    },
  }
}

const totalCalls = (calls) => calls.findTeam.length + calls.setIssueState.length

describe('status-sync: moves the ticket', () => {
  it('moves a started ticket to the first started state, using the team key from the identifier', async () => {
    const { deps, calls } = fakeDeps()
    const result = await syncTicketStatus({ apiKey: KEY, project, session, to: 'started', deps })

    assert.equal(result.ok, true)
    assert.equal(typeof result.reason, 'string')
    assert.equal(calls.findTeam.length, 1)
    assert.equal(calls.findTeam[0].apiKey, KEY)
    assert.equal(calls.findTeam[0].teamKey, 'LEO')
    assert.equal(calls.findTeam[0].options.fetchImpl, deps.fetchImpl)
    assert.deepEqual(calls.setIssueState, [
      { apiKey: KEY, args: { issueId: 'issue-uuid-12', stateId: 's-progress' }, options: { fetchImpl: deps.fetchImpl } },
    ])
  })

  it('moves a closed ticket to the completed state', async () => {
    const { deps, calls } = fakeDeps()
    const result = await syncTicketStatus({ apiKey: KEY, project, session, to: 'completed', deps })

    assert.equal(result.ok, true)
    assert.equal(calls.setIssueState[0].args.stateId, 's-done')
  })

  it('syncs when the project says nothing about syncStatus, or says true', async () => {
    for (const syncStatus of [undefined, true]) {
      const { deps, calls } = fakeDeps()
      const result = await syncTicketStatus({ apiKey: KEY, project: { ...project, syncStatus }, session, to: 'started', deps })
      assert.equal(result.ok, true)
      assert.equal(calls.setIssueState.length, 1)
    }
  })
})

describe('status-sync: the team states cache', () => {
  it('fetches a team once and reuses its states from the cache', async () => {
    const { deps, calls } = fakeDeps()
    await syncTicketStatus({ apiKey: KEY, project, session, to: 'started', deps })
    await syncTicketStatus({ apiKey: KEY, project, session: { identifier: 'LEO-13', issueId: 'u-13' }, to: 'completed', deps })

    assert.equal(calls.findTeam.length, 1)
    assert.equal(calls.setIssueState.length, 2)
    assert.ok(deps.cache.has('LEO'))
  })

  it('keeps a separate entry for each team key', async () => {
    const { deps, calls } = fakeDeps()
    await syncTicketStatus({ apiKey: KEY, project, session, to: 'started', deps })
    await syncTicketStatus({ apiKey: KEY, project, session: { identifier: 'DT-1', issueId: 'u-1' }, to: 'started', deps })
    await syncTicketStatus({ apiKey: KEY, project, session: { identifier: 'DT-2', issueId: 'u-2' }, to: 'started', deps })

    assert.deepEqual(
      calls.findTeam.map((call) => call.teamKey),
      ['LEO', 'DT']
    )
  })

  it('does not cache a failed team lookup, so the next attempt tries again', async () => {
    const failing = fakeDeps({ findTeamError: new Error('Linear request failed: 500') })
    const first = await syncTicketStatus({ apiKey: KEY, project, session, to: 'started', deps: failing.deps })
    assert.equal(first.ok, false)
    assert.equal(failing.deps.cache.has('LEO'), false)
  })
})

describe('status-sync: skips without calling Linear', () => {
  const skips = [
    ['there is no API key', { apiKey: '' }, /API key/i],
    ['the project turned status sync off', { project: { ...project, syncStatus: false } }, /sync/i],
    ['the session is direct', { session: { identifier: 'SLACK-3', issueId: 'x', direct: true } }, /direct|ticket/i],
    ['the session has no issue id', { session: { identifier: 'LEO-12' } }, /ticket|issue/i],
    ['there is no session at all', { session: null }, /ticket|issue/i],
    ['the identifier has no team-key prefix', { session: { identifier: '12', issueId: 'x' } }, /team/i],
    ['the identifier is missing', { session: { issueId: 'x' } }, /team/i],
    ['the identifier starts with a dash', { session: { identifier: '-12', issueId: 'x' } }, /team/i],
    // A third moment joined `started` and `completed`: `unstarted`, for a task QA has failed.
    // So the refusal names the word rather than listing the two it used to allow.
    ['the target is not a moment a ticket is moved for', { to: 'canceled' }, /"canceled" is not a moment/i],
  ]

  for (const [why, overrides, reason] of skips) {
    it(`when ${why}`, async () => {
      const { deps, calls } = fakeDeps()
      const result = await syncTicketStatus({ apiKey: KEY, project, session, to: 'started', deps, ...overrides })

      assert.equal(result.ok, false)
      assert.match(result.reason, reason)
      assert.equal(totalCalls(calls), 0)
    })
  }
})

describe('status-sync: never throws', () => {
  it('says so when the team has no state of the wanted type', async () => {
    const { deps, calls } = fakeDeps({ states: STATES.filter((state) => state.type !== 'completed') })
    const result = await syncTicketStatus({ apiKey: KEY, project, session, to: 'completed', deps })

    assert.equal(result.ok, false)
    assert.match(result.reason, /LEO/)
    assert.match(result.reason, /completed/)
    assert.equal(calls.setIssueState.length, 0)
  })

  it('returns the reason when the team lookup fails', async () => {
    const { deps } = fakeDeps({ findTeamError: new Error('Linear: the API key lacks permission to read the team') })
    const result = await syncTicketStatus({ apiKey: KEY, project, session, to: 'started', deps })

    assert.equal(result.ok, false)
    assert.match(result.reason, /lacks permission/)
  })

  it('returns the reason when moving the ticket fails', async () => {
    const { deps } = fakeDeps({ setError: new Error('Linear request failed: 503') })
    const result = await syncTicketStatus({ apiKey: KEY, project, session, to: 'completed', deps })

    assert.equal(result.ok, false)
    assert.match(result.reason, /503/)
    assert.match(result.reason, /LEO-12/)
  })

  it('forgets the cached states after a failed move, so a renamed state is picked up next time', async () => {
    const { deps, calls } = fakeDeps({ setError: new Error('Linear request failed: state not found') })
    await syncTicketStatus({ apiKey: KEY, project, session, to: 'completed', deps })
    assert.equal(deps.cache.has('LEO'), false)
    await syncTicketStatus({ apiKey: KEY, project, session, to: 'completed', deps })
    assert.equal(calls.findTeam.length, 2)
  })

  it('does not throw when given nothing at all', async () => {
    const result = await syncTicketStatus({})
    assert.equal(result.ok, false)
    assert.equal(typeof result.reason, 'string')
    const bare = await syncTicketStatus()
    assert.equal(bare.ok, false)
    const nullDeps = await syncTicketStatus({ apiKey: KEY, project, session, to: 'canceled', deps: null })
    assert.equal(nullDeps.ok, false)
  })

  it('does not throw when a team answer has no states list', async () => {
    const { deps } = fakeDeps({ states: null })
    const result = await syncTicketStatus({ apiKey: KEY, project, session, to: 'started', deps })
    assert.equal(result.ok, false)
    assert.match(result.reason, /started/)
  })
})
