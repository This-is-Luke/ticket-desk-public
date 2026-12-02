import test from 'node:test'
import assert from 'node:assert/strict'
import { pollJiraOnce, startJiraIntake } from '../lib/intake-jira.mjs'

const auth = { site: 'https://example.atlassian.net', email: 'o@example.com', token: 't' }
const project = { id: 'p1', intake: { kind: 'jira', projectKey: 'ABC', label: 'desk', assignee: 'me' } }
const ticket = (n) => ({ id: `10${n}`, identifier: `ABC-${n}`, title: `T${n}`, description: 'd', url: `https://example.atlassian.net/browse/ABC-${n}`, createdAt: `2026-11-0${n}T00:00:00.000Z`, priority: '', creator: 'A', source: 'Jira' })

function memoryStore(initial) {
  const intake = new Map(initial ? [['p1', initial]] : [])
  return {
    getIntake: (id) => ({ cursor: intake.get(id)?.cursor ?? null, seen: [...(intake.get(id)?.seen ?? [])] }),
    setIntake: (id, value) => intake.set(id, { cursor: value.cursor ?? null, seen: [...value.seen] }),
  }
}

test('every labelled ticket not yet carded gets one card, and is remembered', async () => {
  const store = memoryStore()
  const cards = []
  const search = async (_auth, query) => {
    assert.deepEqual(query, { projectKey: 'ABC', label: 'desk', assignee: 'me', fetchImpl: undefined })
    return [ticket(1), ticket(2)]
  }
  const first = await pollJiraOnce({ project, auth, store, postCard: async (card) => cards.push(card), search })
  assert.equal(first.posted, 2)
  assert.match(cards[0].text, /ABC-1/)
  assert.equal(cards[0].metadata.event_payload.id, '101')
  assert.deepEqual(store.getIntake('p1').seen, ['101', '102'])
  const second = await pollJiraOnce({ project, auth, store, postCard: async (card) => cards.push(card), search })
  assert.equal(second.posted, 0)
  assert.equal(cards.length, 2)
})

test('a ticket that loses the label is forgotten, so giving it the label again cards it again', async () => {
  const store = memoryStore({ seen: ['101', '102'] })
  const cards = []
  const postCard = async (card) => cards.push(card)
  await pollJiraOnce({ project, auth, store, postCard, search: async () => [ticket(2)] })
  assert.deepEqual(store.getIntake('p1').seen, ['102'])
  await pollJiraOnce({ project, auth, store, postCard, search: async () => [ticket(1), ticket(2)] })
  assert.equal(cards.length, 1)
  assert.match(cards[0].text, /ABC-1/)
})

test('a search that fails changes nothing: no card, and nothing forgotten', async () => {
  const store = memoryStore({ seen: ['101'] })
  await assert.rejects(pollJiraOnce({ project, auth, store, postCard: async () => assert.fail('no card'), search: async () => { throw new Error('Jira request failed: 503') } }), /503/)
  assert.deepEqual(store.getIntake('p1').seen, ['101'])
})

test('a card that cannot be posted leaves that ticket for the next round, and keeps the earlier ones', async () => {
  const store = memoryStore()
  let calls = 0
  const postCard = async () => { calls += 1; if (calls === 2) throw new Error('slack down') }
  await assert.rejects(pollJiraOnce({ project, auth, store, postCard, search: async () => [ticket(1), ticket(2), ticket(3)] }), /slack down/)
  assert.deepEqual(store.getIntake('p1').seen, ['101'])
})

test('one round posts a bounded number of cards and says how many are waiting', async () => {
  const store = memoryStore()
  const notes = []
  const out = await pollJiraOnce({ project, auth, store, postCard: async () => {}, postNote: async (text) => notes.push(text), maxCards: 2, search: async () => [ticket(1), ticket(2), ticket(3), ticket(4)] })
  assert.equal(out.posted, 2)
  assert.match(notes[0], /2 more labelled tickets are waiting in Jira/)
  assert.deepEqual(store.getIntake('p1').seen, ['101', '102'])
})

test('startJiraIntake: off, and said once, when Jira is not set up; otherwise only jira projects are polled', async () => {
  const logged = []
  const off = startJiraIntake({ projects: [project], auth: null, store: memoryStore(), postCardFor: () => async () => {}, pollSeconds: 30, log: (line) => logged.push(line) })
  await off.ready
  off.stop()
  assert.equal(logged.length, 1)
  assert.match(logged[0], /JIRA_SITE, JIRA_EMAIL and JIRA_API_TOKEN/)

  const asked = []
  const on = startJiraIntake({
    projects: () => [project, { id: 'other', intake: { kind: 'poll', teamKey: 'X', linearProject: 'Y' } }],
    auth,
    store: memoryStore(),
    postCardFor: () => async () => {},
    pollSeconds: 30,
    search: async (_auth, query) => { asked.push(query.projectKey); return [] },
  })
  await on.ready
  on.stop()
  assert.deepEqual(asked, ['ABC'])
})

test('startJiraIntake: a failing project is logged once, and once more when it recovers', async () => {
  const logged = []
  let fail = true
  const intake = startJiraIntake({ projects: [project], auth, store: memoryStore(), postCardFor: () => async () => {}, pollSeconds: 30, log: (line) => logged.push(line), search: async () => { if (fail) throw new Error('boom'); return [] } })
  await intake.ready
  await intake.poll()
  fail = false
  await intake.poll()
  intake.stop()
  assert.equal(logged.length, 2)
  assert.match(logged[0], /intake for project p1 failed: boom/)
  assert.match(logged[1], /working again/)
})
