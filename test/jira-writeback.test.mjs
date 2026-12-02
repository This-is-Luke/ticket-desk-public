import test from 'node:test'
import assert from 'node:assert/strict'
import { syncTicketStatus } from '../lib/status-sync.mjs'
import { notifyRequester } from '../lib/outcome.mjs'
import { checkJira, checkJiraHome } from '../lib/doctor.mjs'

const jira = { site: 'https://example.atlassian.net', email: 'o@example.com', token: 't' }
const project = (intake = {}) => ({ id: 'alpha', name: 'Alpha', intake: { kind: 'jira', projectKey: 'ABC', label: 'desk', assignee: 'me', ...intake } })
const session = { identifier: 'ABC-7', issueId: '1007' }

test('status: a jira ticket moves to the configured status when work starts and when it closes', async () => {
  const moves = []
  const moveIssue = async (auth, { issueId, statusName }) => { moves.push([auth.site, issueId, statusName]); return { moved: true, to: statusName } }
  const p = project({ startStatus: 'In Progress', closeStatus: 'In Review' })
  assert.deepEqual(await syncTicketStatus({ jira, project: p, session, to: 'started', deps: { moveIssue } }), { ok: true, reason: 'moved ABC-7 to "In Progress" in Jira' })
  assert.equal((await syncTicketStatus({ jira, project: p, session, to: 'completed', deps: { moveIssue } })).ok, true)
  assert.deepEqual(moves, [['https://example.atlassian.net', '1007', 'In Progress'], ['https://example.atlassian.net', '1007', 'In Review']])
})

test('status: with no status configured a jira ticket is left where it is, and Linear is never asked', async () => {
  const deps = { moveIssue: async () => assert.fail('must not move'), findTeam: async () => assert.fail('must not ask Linear'), setIssueState: async () => assert.fail('must not ask Linear') }
  const result = await syncTicketStatus({ apiKey: 'lin', jira, project: project(), session, to: 'started', deps })
  assert.equal(result.ok, false)
  assert.match(result.reason, /no status set for when work starts/)
  assert.match((await syncTicketStatus({ apiKey: 'lin', jira, project: project(), session, to: 'completed', deps })).reason, /when a session is closed/)
})

test('status: the skips that need no request still apply to jira, and a failure is an answer, not a throw', async () => {
  const p = project({ startStatus: 'In Progress' })
  const moveIssue = async () => assert.fail('must not move')
  assert.match((await syncTicketStatus({ jira: null, project: p, session, to: 'started', deps: { moveIssue } })).reason, /Jira is not set up/)
  assert.match((await syncTicketStatus({ jira, project: { ...p, syncStatus: false }, session, to: 'started', deps: { moveIssue } })).reason, /turned off/)
  assert.match((await syncTicketStatus({ jira, project: p, session: { identifier: 'ABC-7' }, to: 'started', deps: { moveIssue } })).reason, /no ticket behind it/)
  const refused = await syncTicketStatus({ jira, project: p, session, to: 'started', deps: { moveIssue: async () => ({ moved: false, reason: 'no move to "In Progress" from where the ticket is; it can go to: Done' }) } })
  assert.deepEqual([refused.ok, /it can go to: Done/.test(refused.reason)], [false, true])
  const broke = await syncTicketStatus({ jira, project: p, session, to: 'started', deps: { moveIssue: async () => { throw new Error('Jira request failed: 500') } } })
  assert.deepEqual([broke.ok, /500/.test(broke.reason)], [false, true])
})

test('comment: a jira project is told on its jira ticket, with the jira account, never through Linear', async () => {
  const sent = []
  const commentJira = async (auth, { issueId, body }) => sent.push([auth.email, issueId, body])
  const told = await notifyRequester({ apiKey: 'lin', jira, project: project(), session, kind: 'started', details: {}, commentJira, fetchImpl: async () => assert.fail('must not call Linear') })
  assert.equal(told, true)
  assert.equal(sent[0][1], '1007')
  assert.match(sent[0][2], /Work has started on this ticket/)
})

test('comment: nothing is sent for a jira project without jira set up, or with requester notes off; a failure is logged', async () => {
  const commentJira = async () => assert.fail('must not comment')
  assert.equal(await notifyRequester({ apiKey: 'lin', jira: null, project: project(), session, kind: 'started', commentJira }), false)
  assert.equal(await notifyRequester({ jira, project: { ...project(), notifyRequester: false }, session, kind: 'started', commentJira }), false)
  const logged = []
  const failed = await notifyRequester({ jira, project: project(), session, kind: 'closed', details: {}, commentJira: async () => { throw new Error('Jira request failed: 403') }, log: (line) => logged.push(line) })
  assert.equal(failed, false)
  assert.match(logged[0], /could not comment on ABC-7 in Jira: Jira request failed: 403/)
})

test('doctor: Jira is not needed until a project uses it; then all three settings must work together', async () => {
  assert.equal((await checkJira({ config: {}, needed: false })).ok, true)
  const missing = await checkJira({ config: { jiraSite: 'https://example.atlassian.net' }, needed: true })
  assert.equal(missing.ok, false)
  assert.match(missing.fix, /JIRA_SITE, JIRA_EMAIL and JIRA_API_TOKEN/)
  const badSite = await checkJira({ config: { jiraSite: 'http://example.atlassian.net', jiraEmail: 'o@example.com', jiraApiToken: 't' }, needed: true })
  assert.equal(badSite.ok, false)
  const good = await checkJira({ config: { jiraSite: 'https://example.atlassian.net', jiraEmail: 'o@example.com', jiraApiToken: 't' }, needed: true, who: async () => ({ accountId: 'a1', name: 'Owner' }) })
  assert.equal(good.ok, true)
  assert.match(good.detail, /Owner/)
  const refused = await checkJira({ config: { jiraSite: 'https://example.atlassian.net', jiraEmail: 'o@example.com', jiraApiToken: 'secret-tok' }, needed: true, who: async () => { throw new Error('Jira request failed: 401') } })
  assert.equal(refused.ok, false)
  assert.doesNotMatch(JSON.stringify(refused), /secret-tok/)
})

test('doctor: a jira project is checked by running its own search, and says how many tickets are waiting', async () => {
  assert.equal(await checkJiraHome({ id: 'x', intake: { kind: 'poll' } }, { jira }), null)
  const found = await checkJiraHome(project(), { jira, search: async () => [{ identifier: 'ABC-1' }, { identifier: 'ABC-2' }] })
  assert.equal(found.ok, true)
  assert.match(found.detail, /2 open ticket\(s\) labelled desk and assigned to you in ABC/)
  const anyone = await checkJiraHome(project({ assignee: 'anyone' }), { jira, search: async () => [] })
  assert.doesNotMatch(anyone.detail, /assigned to you/)
  const broken = await checkJiraHome(project(), { jira, search: async () => { throw new Error('Jira request failed: 400 The value \'ABC\' does not exist for the field \'project\'.') } })
  assert.equal(broken.ok, false)
  assert.match(broken.detail, /does not exist/)
  assert.equal(await checkJiraHome(project(), { jira: null }), null)
})

test('doctor: a jira project is not described as a Linear one', async () => {
  const { checkLinearHome } = await import('../lib/doctor.mjs')
  const asked = async () => assert.fail('must not ask Linear')
  assert.equal(await checkLinearHome(project(), { apiKey: 'lin', findTeam: asked, findProject: asked }), null)
})
