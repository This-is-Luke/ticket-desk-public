import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createControl } from '../lib/control.mjs'
import { loadProjects } from '../lib/projects.mjs'
import { openStore } from '../lib/store.mjs'

const tmp = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `ticket-desk-cj-${name}-`))
const jira = { site: 'https://example.atlassian.net', email: 'o@example.com', token: 't' }
const never = (what) => async () => assert.fail(`must not ${what}`)

function harness({ withJira = true, fetchJiraTicket, moveIssue } = {}) {
  const file = path.join(tmp('cfg'), 'projects.json')
  fs.writeFileSync(file, JSON.stringify({ projects: [{ id: 'alpha', name: 'Alpha', channelId: 'C0ALPHA001', repoDir: '/repos/alpha', mode: 'worktree', worktreeRoot: '/trees/alpha', intake: { kind: 'jira', projectKey: 'ABC', label: 'desk', startStatus: 'In Progress' } }] }))
  const config = { linearApiKey: 'lin_api_fake', projects: loadProjects({ file, profileNames: ['generic', 'node-web', 'unreal'] }) }
  const seen = { posts: [], cards: [], errors: [] }
  const control = createControl({
    config,
    store: openStore(tmp('state')),
    slack: async (method, body) => {
      if (method === 'chat.postMessage') seen.cards.push(body)
      return { ok: true, ts: '900.1' }
    },
    post: async (channel, threadTs, text) => void seen.posts.push(text),
    run: never('run a command'),
    linear: { fetchIssueMeta: never('ask Linear'), findTeam: never('ask Linear'), setIssueState: never('ask Linear') },
    fetchTicket: never('ask Linear'),
    jira: withJira ? jira : null,
    fetchJiraTicket,
    moveJiraIssue: moveIssue,
    runPlanning: never('plan'),
    saveFiles: async () => ({ saved: [], skipped: [] }),
    attachDirOf: (identifier) => `/state/attachments/${identifier}`,
    reloadProjects: async () => {},
    addProject: () => {},
    linkDesk: () => ({ movedFrom: null }),
    log: { error: (...parts) => seen.errors.push(parts.join(' ')), info: () => {} },
  })
  return { control, seen, project: config.projects.byId('alpha') }
}

test('a jira ticket is brought up on request from Jira, and Linear is never asked', async () => {
  const h = harness({ fetchJiraTicket: async (auth, identifier) => ({ id: '1052', identifier, title: 'A ticket', description: 'Do it', url: `${auth.site}/browse/${identifier}`, creator: 'Rosa', source: 'Jira' }) })
  await h.control.cardRequest(h.project, { identifier: 'ABC-52', threadTs: '100.1' })
  const card = h.seen.cards.at(-1)
  assert.equal(card.channel, 'C0ALPHA001')
  assert.equal(card.metadata.event_payload.id, '1052')
  assert.match(JSON.stringify(card.blocks), /Open in Jira/)
})

test('a number from another jira project is refused without asking; so is everything when Jira is not set up', async () => {
  const h = harness({ fetchJiraTicket: never('ask Jira') })
  await h.control.cardRequest(h.project, { identifier: 'XYZ-52', threadTs: '100.1' })
  assert.match(h.seen.posts[0], /not a ticket of/)
  const off = harness({ withJira: false, fetchJiraTicket: never('ask Jira') })
  await off.control.cardRequest(off.project, { identifier: 'ABC-52', threadTs: '100.1' })
  assert.match(off.seen.posts[0], /Jira is not set up/)
  assert.equal(h.seen.cards.length + off.seen.cards.length, 0)
})

test('a jira failure on request is said in the thread, not thrown', async () => {
  const h = harness({ fetchJiraTicket: async () => { throw new Error('Jira request failed: 404') } })
  await h.control.cardRequest(h.project, { identifier: 'ABC-52', threadTs: '100.1' })
  assert.match(h.seen.posts[0], /Jira could not be asked.*404/)
})

test('status sync for a jira project goes to Jira with the jira account; a refusal is logged once', async () => {
  const moves = []
  const h = harness({ moveIssue: async (auth, input) => { moves.push([auth.email, input.issueId, input.statusName]); return { moved: true, to: 'In Progress' } } })
  const session = { identifier: 'ABC-52', issueId: '1052' }
  assert.equal((await h.control.syncStatus(h.project, session, 'started')).ok, true)
  assert.deepEqual(moves, [['o@example.com', '1052', 'In Progress']])
  // No close status is set for this project: a quiet skip, not an error in the log.
  assert.equal((await h.control.syncStatus(h.project, session, 'completed')).ok, false)
  assert.equal(h.seen.errors.length, 0)
  const refusing = harness({ moveIssue: async () => ({ moved: false, reason: 'it can go to: Done' }) })
  await refusing.control.syncStatus(refusing.project, session, 'started')
  assert.match(refusing.seen.errors[0], /could not move ABC-52 in Jira/)
})
