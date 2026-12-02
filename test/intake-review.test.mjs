import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { pollOnce, startIntake } from '../lib/intake-linear.mjs'

const KEY = 'lin_api_fake_key_for_tests'
const STARTED_AT = '2026-11-27T10:00:00.000Z'
const now = () => Date.parse(STARTED_AT)
const project = (id, linearProject) => ({ id, name: id, intake: { kind: 'poll', teamKey: 'DT', linearProject } })
const node = (n) => ({
  id: `uuid-${n}`,
  identifier: `DT-${n}`,
  title: `Ticket ${n}`,
  description: '',
  url: `https://linear.app/x/DT-${n}`,
  createdAt: `2026-11-27T11:0${n}:00.000Z`,
  creator: { name: 'Rosa' },
  state: { type: 'unstarted' },
})
function fakeStore(initial = {}) {
  const state = new Map(Object.entries(initial))
  return {
    getIntake: (id) => {
      const held = state.get(id) ?? { cursor: null, seen: [] }
      return { cursor: held.cursor, seen: [...held.seen] }
    },
    setIntake: (id, value) => state.set(id, { cursor: value.cursor ?? null, seen: [...(value.seen ?? [])] }),
    markSeen(id, issueId) {
      const held = this.getIntake(id)
      if (!held.seen.includes(issueId)) this.setIntake(id, { cursor: held.cursor, seen: [...held.seen, issueId] })
    },
  }
}
const answering = (byProject) => async (url, options) => {
  const body = JSON.parse(options.body)
  const name = JSON.stringify(body.variables).match(/"(Alpha|Beta)"/)?.[1]
  return { ok: true, status: 200, json: async () => ({ data: { issues: { nodes: byProject[name] ?? [] } } }) }
}

/**
 * Found by review on 2026-11-28 and reproduced. A round copied the seen-list when it began and
 * wrote that copy back after each card, wiping any ticket marked as seen in the meantime — so
 * a ticket the desk had just created itself got a card on the next round.
 */
describe('a ticket marked as seen while a round is running stays seen', () => {
  it('does not post a card for it later in the same round, and keeps the mark afterwards', async () => {
    const store = fakeStore({ alpha: { cursor: STARTED_AT, seen: [] } })
    const posted = []
    await pollOnce({
      project: project('alpha', 'Alpha'),
      apiKey: KEY,
      store,
      startedAt: STARTED_AT,
      now,
      fetchImpl: answering({ Alpha: [node(1), node(2), node(3)] }),
      postCard: async (card) => {
        posted.push(card.metadata.event_payload.identifier)
        // The desk creates DT-2 itself while this round is posting DT-1, and marks it.
        if (posted.length === 1) {
          store.markSeen('alpha', 'uuid-2')
          store.markSeen('alpha', 'uuid-made-by-desk')
        }
      },
    })
    assert.deepEqual(posted, ['DT-1', 'DT-3'])
    const seen = store.getIntake('alpha').seen
    for (const id of ['uuid-1', 'uuid-2', 'uuid-3', 'uuid-made-by-desk']) assert.ok(seen.includes(id), id)
  })
})

/**
 * Also found by that review: reading the registry again stopped intake and started a new one.
 * A round still running in the old one and the first round of the new one both posted the
 * same ticket, and "while this PC was off" was stamped on tickets filed while it was on.
 */
describe('intake follows the registry without being restarted', () => {
  it('serves a project added after it started, with no restart and no duplicate cards', async () => {
    const store = fakeStore({ alpha: { cursor: STARTED_AT, seen: [] } })
    const projects = [project('alpha', 'Alpha')]
    const posted = []
    const intake = startIntake({
      projects: () => projects,
      apiKey: KEY,
      store,
      pollSeconds: 3600,
      now,
      log: () => {},
      fetchImpl: answering({ Alpha: [node(1)], Beta: [node(2)] }),
      postCardFor: (target) => async (card) => void posted.push(`${target.id}:${card.metadata.event_payload.identifier}`),
    })
    await intake.ready
    assert.deepEqual(posted, ['alpha:DT-1'])

    projects.push(project('beta', 'Beta'))
    await intake.poll()
    assert.deepEqual(posted, ['alpha:DT-1'], 'a new project’s first round only sets its starting point')
    await intake.poll()
    assert.deepEqual(posted, ['alpha:DT-1', 'beta:DT-2'])
    await intake.poll()
    assert.deepEqual(posted, ['alpha:DT-1', 'beta:DT-2'])
    intake.stop()
  })

  it('never runs two rounds for one project at once, however often it is asked', async () => {
    const store = fakeStore({ alpha: { cursor: STARTED_AT, seen: [] } })
    let release
    const gate = new Promise((resolve) => (release = resolve))
    const posted = []
    const intake = startIntake({
      projects: () => [project('alpha', 'Alpha')],
      apiKey: KEY,
      store,
      pollSeconds: 3600,
      now,
      log: () => {},
      fetchImpl: answering({ Alpha: [node(1)] }),
      postCardFor: () => async (card) => {
        await gate
        posted.push(card.metadata.event_payload.identifier)
      },
    })
    const extra = [intake.poll(), intake.poll(), intake.poll()]
    release()
    await Promise.all([intake.ready, ...extra])
    assert.deepEqual(posted, ['DT-1'])
    intake.stop()
  })

  it('still accepts a plain list of projects', async () => {
    const store = fakeStore({ alpha: { cursor: STARTED_AT, seen: [] } })
    const posted = []
    const intake = startIntake({
      projects: [project('alpha', 'Alpha')],
      apiKey: KEY,
      store,
      pollSeconds: 3600,
      now,
      log: () => {},
      fetchImpl: answering({ Alpha: [node(1)] }),
      postCardFor: () => async (card) => void posted.push(card.metadata.event_payload.identifier),
    })
    await intake.ready
    assert.deepEqual(posted, ['DT-1'])
    intake.stop()
  })
})
