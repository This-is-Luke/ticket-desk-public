import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadProjects, validateProjects } from '../lib/projects.mjs'
import { SECRET_ENV_KEYS, loadConfig, withoutSecrets } from '../lib/config.mjs'
import { buildTicketCard } from '../lib/card.mjs'

const PROFILES = ['generic', 'node-web', 'unreal']
const base = (overrides = {}) => ({ id: 'alpha', name: 'Alpha', channelId: 'C0123ABCD', repoDir: '/abs/repo', mode: 'worktree', worktreeRoot: '/abs/trees', ...overrides })
const check = (projects) => validateProjects(projects, { profileNames: PROFILES })
const jira = (extra = {}) => ({ kind: 'jira', projectKey: 'ABC', label: 'desk', ...extra })

test('a jira intake is accepted, with "assigned to me" as the default', () => {
  assert.deepEqual(check([base({ intake: jira() })])[0].intake, { kind: 'jira', projectKey: 'ABC', label: 'desk', assignee: 'me' })
  assert.deepEqual(check([base({ intake: jira({ assignee: 'anyone', startStatus: 'In Progress', closeStatus: 'In Review' }) })])[0].intake, {
    kind: 'jira',
    projectKey: 'ABC',
    label: 'desk',
    assignee: 'anyone',
    startStatus: 'In Progress',
    closeStatus: 'In Review',
  })
})

test('a jira intake with a bad or missing value stops the desk, naming the field', () => {
  const bad = [
    [jira({ projectKey: 'abc' }), /intake\.projectKey/],
    [jira({ projectKey: undefined }), /intake\.projectKey/],
    [jira({ label: 'two words' }), /intake\.label/],
    [jira({ label: 'x" OR 1=1' }), /intake\.label/],
    [jira({ label: undefined }), /intake\.label/],
    [jira({ assignee: 'sam' }), /intake\.assignee/],
    [jira({ startStatus: '' }), /intake\.startStatus/],
    [jira({ closeStatus: 'a"b' }), /intake\.closeStatus/],
    [jira({ teamKey: 'ABC' }), /unknown key "teamKey"/],
  ]
  for (const [intake, message] of bad) assert.throws(() => check([base({ intake })]), message)
})

test('one Jira project key belongs to one desk project, and never doubles as a Linear team key', () => {
  const second = (intake) => base({ id: 'beta', name: 'Beta', channelId: 'C0999ZZZZ', repoDir: '/abs/other', worktreeRoot: '/abs/other-trees', intake })
  assert.throws(() => check([base({ intake: jira() }), second(jira({ label: 'other' }))]), /Jira project ABC already belongs to project "alpha"/)
  assert.throws(() => check([base({ intake: jira() }), second({ kind: 'webhook', teamKeys: ['ABC'] })]), /ABC/)
  assert.throws(() => check([base({ intake: { kind: 'poll', teamKey: 'ABC', linearProject: 'X' } }), second(jira())]), /ABC/)
})

test('a ticket number finds its jira project', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ticket-desk-jira-'))
  const file = path.join(dir, 'projects.json')
  fs.writeFileSync(file, JSON.stringify({ projects: [base({ intake: jira() })] }))
  const registry = loadProjects({ file, profileNames: PROFILES })
  assert.equal(registry.forIdentifier('ABC-12')?.id, 'alpha')
  assert.equal(registry.forIdentifier('XYZ-12'), null)
})

test('the Jira token is a secret: read from the env, and blanked for everything the desk starts', () => {
  assert.ok(SECRET_ENV_KEYS.includes('JIRA_API_TOKEN'))
  assert.equal(withoutSecrets({ JIRA_API_TOKEN: 'tok', JIRA_SITE: 'https://example.atlassian.net' }).JIRA_API_TOKEN, '')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ticket-desk-jira-'))
  const file = path.join(dir, 'projects.json')
  fs.writeFileSync(file, JSON.stringify({ projects: [base({ intake: jira() })] }))
  const config = loadConfig({ SLACK_APP_TOKEN: 'xapp-1', SLACK_BOT_TOKEN: 'xoxb-1', SLACK_ALLOWED_USER_IDS: 'U1', TICKET_PROJECTS_FILE: file, TICKET_STATE_DIR: dir, JIRA_SITE: ' https://example.atlassian.net ', JIRA_EMAIL: 'o@example.com', JIRA_API_TOKEN: 'tok' })
  assert.deepEqual([config.jiraSite, config.jiraEmail, config.jiraApiToken], ['https://example.atlassian.net', 'o@example.com', 'tok'])
})

test('a card says where its ticket lives', () => {
  const text = (ticket) => JSON.stringify(buildTicketCard(ticket, { projectId: 'alpha' }).blocks)
  assert.match(text({ identifier: 'ABC-1', title: 't', url: 'https://example.atlassian.net/browse/ABC-1', source: 'Jira' }), /Open in Jira/)
  assert.match(text({ identifier: 'WS-1', title: 't', url: 'https://linear.app/x' }), /Open in Linear/)
  assert.match(text({ identifier: 'WS-1', title: 't', url: 'https://linear.app/x', source: '<script>' }), /Open in Linear/)
})
