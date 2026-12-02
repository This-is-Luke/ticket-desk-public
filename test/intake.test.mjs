import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { pollOnce, startIntake } from '../lib/intake-linear.mjs'

const KEY = 'lin_api_fake_key_for_tests'
const STARTED_AT = '2026-11-27T10:00:00.000Z'

const project = (overrides = {}) => ({
  id: 'dawn-maps',
  name: 'Dawn Maps',
  intake: { kind: 'poll', teamKey: 'DT', linearProject: 'Dawn Maps' },
  ...overrides,
})

/** Stands in for lib/store.mjs: the same two methods, held in memory. */
function fakeStore(initial = {}) {
  const state = new Map(Object.entries(initial))
  return {
    getIntake: (id) => state.get(id) ?? { cursor: null, seen: [] },
    setIntake: (id, value) =>
      state.set(id, { cursor: value.cursor ?? null, seen: [...(value.seen ?? [])] }),
    read: (id) => state.get(id),
  }
}

const node = (overrides = {}) => ({
  id: 'uuid-1',
  identifier: 'DT-1',
  title: 'One',
  description: 'body',
  url: 'https://linear.app/acme/issue/DT-1',
  createdAt: '2026-11-27T11:00:00.000Z',
  priority: 2,
  priorityLabel: 'High',
  creator: { name: 'Rosa' },
  state: { type: 'started' },
  ...overrides,
})

/** Answers every Linear query with the same nodes, so repeated polls see the same tickets. */
function fetchReturning(nodes) {
  const impl = async (url, options) => {
    impl.calls.push(JSON.parse(options.body))
    return { ok: true, status: 200, json: async () => ({ data: { issues: { nodes } } }) }
  }
  impl.calls = []
  return impl
}

const now = () => Date.parse(STARTED_AT)

describe('poll intake: one poll', () => {
  it('posts nothing on the first ever poll and remembers where it started', async () => {
    const store = fakeStore()
    const posted = []
    const fetchImpl = fetchReturning([node()])

    const result = await pollOnce({
      project: project(),
      apiKey: KEY,
      store,
      postCard: async (card) => posted.push(card),
      now,
      startedAt: STARTED_AT,
      fetchImpl,
    })

    assert.deepEqual(result, { posted: 0 })
    assert.equal(posted.length, 0)
    assert.equal(fetchImpl.calls.length, 0, 'a first poll has nothing to ask for')
    // lib/intake-linear.mjs: the first cursor is set a short margin before the desk's own
    // clock, because that clock is not Linear's and the filter is on Linear's timestamps.
    const { cursor } = store.read('dawn-maps')
    assert.deepEqual(store.read('dawn-maps').seen, [])
    assert.ok(cursor < STARTED_AT, `${cursor} should be a little before ${STARTED_AT}`)
    assert.ok(Date.parse(STARTED_AT) - Date.parse(cursor) <= 5 * 60 * 1000, 'but only a little')
  })

  it('caps how many cards one round posts, and says how many are waiting', async () => {
    // Nobody has to act for a card to be posted and its files fetched, so one person filing
    // two hundred tickets must not turn into two hundred cards and their attachments at once.
    const nodes = Array.from({ length: 25 }, (_, index) =>
      node({
        id: `uuid-${index}`,
        identifier: `DT-${index}`,
        createdAt: new Date(Date.parse('2026-11-27T11:00:00.000Z') + index * 1000).toISOString(),
      })
    )
    const store = fakeStore({ 'dawn-maps': { cursor: STARTED_AT, seen: [] } })
    const posted = []
    const notes = []
    const run = () =>
      pollOnce({
        project: project(),
        apiKey: KEY,
        store,
        postCard: async (card) => posted.push(card),
        postNote: async (text) => notes.push(text),
        maxCards: 10,
        now,
        startedAt: STARTED_AT,
        fetchImpl: fetchReturning(nodes),
      })

    assert.deepEqual(await run(), { posted: 10 })
    assert.equal(posted.length, 10)
    assert.equal(notes.length, 1)
    assert.match(notes[0], /15 more new tickets are waiting/)

    // The rest follow on the next rounds, in order, and nothing is lost.
    assert.deepEqual(await run(), { posted: 10 })
    assert.deepEqual(await run(), { posted: 5 })
    assert.equal(posted.length, 25)
    assert.equal(notes.length, 2)
    assert.deepEqual(
      posted.map((card) => card.metadata.event_payload.identifier),
      nodes.map((item) => item.identifier)
    )
  })

  it('posts a new ticket once, however many times it polls', async () => {
    const store = fakeStore({ 'dawn-maps': { cursor: STARTED_AT, seen: [] } })
    const posted = []
    const fetchImpl = fetchReturning([node()])
    const run = () =>
      pollOnce({
        project: project(),
        apiKey: KEY,
        store,
        postCard: async (card) => posted.push(card),
        now,
        startedAt: STARTED_AT,
        fetchImpl,
      })

    assert.deepEqual(await run(), { posted: 1 })
    assert.deepEqual(await run(), { posted: 0 })
    assert.deepEqual(await run(), { posted: 0 })

    assert.equal(posted.length, 1)
    assert.equal(posted[0].text, 'New ticket DT-1: One')
    assert.equal(posted[0].metadata.event_payload.project, 'dawn-maps')
    assert.deepEqual(store.read('dawn-maps').seen, ['uuid-1'])
  })

  it('advances the cursor to the newest ticket it posted', async () => {
    const store = fakeStore({ 'dawn-maps': { cursor: STARTED_AT, seen: [] } })
    const fetchImpl = fetchReturning([
      node({ id: 'b', identifier: 'DT-2', createdAt: '2026-11-27T12:00:00.000Z' }),
      node({ id: 'a', identifier: 'DT-1', createdAt: '2026-11-27T11:00:00.000Z' }),
    ])

    const result = await pollOnce({
      project: project(),
      apiKey: KEY,
      store,
      postCard: async () => {},
      now,
      startedAt: STARTED_AT,
      fetchImpl,
    })

    assert.deepEqual(result, { posted: 2 })
    assert.equal(store.read('dawn-maps').cursor, '2026-11-27T12:00:00.000Z')
    assert.deepEqual(store.read('dawn-maps').seen, ['a', 'b'])
  })

  it('loses nothing when posting fails: unseen, cursor unmoved, retried next poll', async () => {
    const store = fakeStore({ 'dawn-maps': { cursor: STARTED_AT, seen: [] } })
    const fetchImpl = fetchReturning([node()])
    let fail = true
    const posted = []
    const run = () =>
      pollOnce({
        project: project(),
        apiKey: KEY,
        store,
        postCard: async (card) => {
          if (fail) throw new Error('slack is down')
          posted.push(card)
        },
        now,
        startedAt: STARTED_AT,
        fetchImpl,
      })

    await assert.rejects(run, /slack is down/)
    assert.deepEqual(store.read('dawn-maps'), { cursor: STARTED_AT, seen: [] })

    fail = false
    assert.deepEqual(await run(), { posted: 1 })
    assert.equal(posted.length, 1)
    assert.deepEqual(store.read('dawn-maps'), {
      cursor: '2026-11-27T11:00:00.000Z',
      seen: ['uuid-1'],
    })
  })

  it('keeps the tickets it already posted when a later one fails', async () => {
    const store = fakeStore({ 'dawn-maps': { cursor: STARTED_AT, seen: [] } })
    const fetchImpl = fetchReturning([
      node({ id: 'a', identifier: 'DT-1', createdAt: '2026-11-27T11:00:00.000Z' }),
      node({ id: 'b', identifier: 'DT-2', createdAt: '2026-11-27T12:00:00.000Z' }),
    ])

    await assert.rejects(
      () =>
        pollOnce({
          project: project(),
          apiKey: KEY,
          store,
          postCard: async (card) => {
            if (card.text.includes('DT-2')) throw new Error('slack is down')
          },
          now,
          startedAt: STARTED_AT,
          fetchImpl,
        }),
      /slack is down/
    )

    assert.deepEqual(store.read('dawn-maps'), {
      cursor: '2026-11-27T11:00:00.000Z',
      seen: ['a'],
    })
  })

  it('tells the channel when a ticket was filed while the PC was off', async () => {
    const store = fakeStore({ 'dawn-maps': { cursor: '2026-11-27T08:00:00.000Z', seen: [] } })
    const posted = []
    const fetchImpl = fetchReturning([
      node({ id: 'old', identifier: 'DT-1', createdAt: '2026-11-27T09:04:00.000Z' }),
      node({ id: 'new', identifier: 'DT-2', createdAt: '2026-11-27T11:00:00.000Z' }),
    ])

    await pollOnce({
      project: project(),
      apiKey: KEY,
      store,
      postCard: async (card) => posted.push(card),
      now,
      startedAt: STARTED_AT,
      fetchImpl,
    })

    const lines = (card) =>
      card.blocks.filter((block) => block.type === 'context').map((block) => block.elements[0].text)
    assert.ok(
      lines(posted[0]).some((text) => text === 'Filed 2026-11-27 09:04 UTC while this PC was off.'),
      `missing note: ${JSON.stringify(lines(posted[0]))}`
    )
    assert.ok(!lines(posted[1]).some((text) => text.includes('while this PC was off')))
  })

  it('does not step past a ticket filed at the same moment as the last one carded', async () => {
    // lib/linear.mjs filters on createdAt >= the cursor, and the cursor is one ticket's own
    // createdAt. Two tickets can share it to the millisecond; with a strict > the second one
    // would be filtered out of every later fetch and silently never arrive.
    const at = '2026-11-27T11:00:00.000Z'
    const all = [
      node({ id: 'first', identifier: 'DT-1', createdAt: at }),
      node({ id: 'second', identifier: 'DT-2', createdAt: at }),
    ]
    /** Linear as it really answers: it applies the createdAt filter the query asks for. */
    const honouringFetch = async (url, options) => {
      const body = JSON.parse(options.body)
      const bound = body.variables.filter.createdAt
      const kept = all.filter((item) =>
        bound.gte !== undefined ? item.createdAt >= bound.gte : item.createdAt > bound.gt
      )
      return { ok: true, status: 200, json: async () => ({ data: { issues: { nodes: kept } } }) }
    }

    const store = fakeStore({ 'dawn-maps': { cursor: STARTED_AT, seen: [] } })
    const posted = []
    let failSecond = true
    const run = () =>
      pollOnce({
        project: project(),
        apiKey: KEY,
        store,
        postCard: async (card) => {
          if (failSecond && card.text.includes('DT-2')) throw new Error('ratelimited')
          posted.push(card.text)
        },
        now,
        startedAt: STARTED_AT,
        fetchImpl: honouringFetch,
      })

    await assert.rejects(run, /ratelimited/)
    assert.deepEqual(posted, ['New ticket DT-1: One'])

    failSecond = false
    await run()
    assert.deepEqual(posted, ['New ticket DT-1: One', 'New ticket DT-2: One'])
    assert.deepEqual(store.read('dawn-maps').seen, ['first', 'second'])
  })

  it('remembers only the last 500 tickets it has seen', async () => {
    const seen = Array.from({ length: 500 }, (_, index) => `old-${index}`)
    const store = fakeStore({ 'dawn-maps': { cursor: STARTED_AT, seen } })
    const fetchImpl = fetchReturning([node({ id: 'fresh' })])

    await pollOnce({
      project: project(),
      apiKey: KEY,
      store,
      postCard: async () => {},
      now,
      startedAt: STARTED_AT,
      fetchImpl,
    })

    const kept = store.read('dawn-maps').seen
    assert.equal(kept.length, 500)
    assert.ok(!kept.includes('old-0'))
    assert.ok(kept.includes('old-1'))
    assert.equal(kept.at(-1), 'fresh')
  })
})

describe('poll intake: many projects', () => {
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

  it('never runs two rounds for one project at once', async () => {
    // A round can outlast the interval: forty pages from Linear, then one Slack post per card.
    // Both rounds would read the same unmoved cursor and post every ticket in the batch twice.
    const store = fakeStore({ 'dawn-maps': { cursor: STARTED_AT, seen: [] } })
    const posted = []
    const intake = startIntake({
      projects: [project()],
      apiKey: KEY,
      store,
      postCardFor: () => async (card) => {
        await wait(120)
        posted.push(card.text)
      },
      pollSeconds: 0.05,
      log: () => {},
      now,
      fetchImpl: fetchReturning([node()]),
    })

    await intake.ready
    await wait(300)
    intake.stop()
    assert.deepEqual(posted, ['New ticket DT-1: One'])
  })

  it('polls nothing and says so once when there is no Linear key', async () => {
    const logs = []
    const fetchImpl = fetchReturning([node()])
    const intake = startIntake({
      projects: [project(), project({ id: 'other' })],
      apiKey: '',
      store: fakeStore(),
      postCardFor: () => async () => assert.fail('nothing should be posted without a key'),
      pollSeconds: 0.01,
      log: (line) => logs.push(line),
      now,
      fetchImpl,
    })
    await intake.ready
    await wait(40)
    intake.stop()

    assert.equal(logs.length, 1)
    assert.match(logs[0], /LINEAR_API_KEY/)
    assert.equal(fetchImpl.calls.length, 0)
  })

  it('keeps polling the healthy project when another one fails, and logs each state change', async () => {
    const store = fakeStore({
      broken: { cursor: STARTED_AT, seen: [] },
      healthy: { cursor: STARTED_AT, seen: [] },
    })
    const logs = []
    const posted = []
    let brokenFails = true

    const fetchImpl = async (url, options) => {
      const body = JSON.parse(options.body)
      const forBroken = JSON.stringify(body.variables).includes('Broken')
      if (forBroken && brokenFails) return { ok: false, status: 500, json: async () => ({}) }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: { issues: { nodes: forBroken ? [node({ id: 'b-1', identifier: 'BR-1' })] : [node()] } },
        }),
      }
    }

    const intake = startIntake({
      projects: [
        project({ id: 'broken', intake: { kind: 'poll', teamKey: 'BR', linearProject: 'Broken' } }),
        project({ id: 'healthy' }),
        project({ id: 'slack-only', intake: { kind: 'none' } }),
      ],
      apiKey: KEY,
      store,
      postCardFor: (target) => async (card) => posted.push([target.id, card.text]),
      pollSeconds: 0.01,
      log: (line) => logs.push(line),
      now,
      fetchImpl,
    })

    await intake.ready
    await wait(60)
    assert.deepEqual(
      posted.filter(([id]) => id === 'healthy'),
      [['healthy', 'New ticket DT-1: One']],
      'the healthy project kept working and posted exactly once'
    )
    assert.equal(logs.filter((line) => /broken/.test(line)).length, 1, 'one line per state change')

    brokenFails = false
    await wait(60)
    intake.stop()

    const brokenLines = logs.filter((line) => /broken/.test(line))
    assert.equal(brokenLines.length, 2, `expected a failure and a recovery, got ${brokenLines}`)
    assert.match(brokenLines[1], /again/)
    assert.deepEqual(
      posted.filter(([id]) => id === 'broken'),
      [['broken', 'New ticket BR-1: One']]
    )
    assert.ok(!posted.some(([id]) => id === 'slack-only'), 'a Slack-only project is never polled')
  })
})
