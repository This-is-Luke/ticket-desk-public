import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { BASE_DENY, DESK_REPO_TOOL, buildSessionSettings } from '../lib/profile.mjs'
import { buildSessionRules } from '../lib/prompt.mjs'
import { sessionEnv } from '../lib/claude-runner.mjs'

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { stdio: 'pipe' }).toString().trim()

function workspace() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ticket-desk-wss-')))
  const repos = path.join(root, 'repos')
  for (const name of ['api', 'web']) {
    const dir = path.join(repos, name)
    fs.mkdirSync(dir, { recursive: true })
    execFileSync('git', ['init', '-q', '-b', 'trunk', dir])
    git(dir, 'config', 'user.email', 'test@example.com')
    git(dir, 'config', 'user.name', 'Test')
    fs.writeFileSync(path.join(dir, 'a.txt'), `${name}\n`)
    git(dir, 'add', '.')
    git(dir, 'commit', '-q', '-m', 'first')
  }
  const tickets = path.join(root, 'tickets')
  const file = path.join(root, 'projects.json')
  const entry = { id: 'alpha', name: 'Alpha', channelId: 'C0ALPHA001', repoDir: repos, mode: 'workspace', worktreeRoot: tickets, baseBranch: 'trunk', profile: 'generic' }
  const plain = { id: 'beta', name: 'Beta', channelId: 'C0BETA0001', repoDir: path.join(repos, 'api'), mode: 'worktree', worktreeRoot: path.join(root, 'beta-trees'), baseBranch: 'trunk', profile: 'generic' }
  fs.writeFileSync(file, JSON.stringify({ projects: [entry, plain] }))
  return { root, repos, tickets, file, project: entry }
}

const tool = (cwd, env, ...args) => spawnSync(process.execPath, [DESK_REPO_TOOL, ...args], { cwd, env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env }, encoding: 'utf8' })

test('permissions: a workspace session may read the workspace, never edit it, and may run the repo tool', () => {
  const project = { id: 'alpha', profile: 'generic', mode: 'workspace', repoDir: '/abs/repos', worktreeRoot: '/abs/tickets' }
  const { permissions } = buildSessionSettings(project)
  assert.ok(permissions.allow.includes(`Bash(${DESK_REPO_TOOL}:*)`))
  assert.ok(permissions.allow.includes('Read(//abs/repos/**)'))
  for (const rule of ['Edit(//abs/repos/**)', 'Write(//abs/repos/**)']) assert.ok(permissions.deny.includes(rule), rule)
  for (const rule of BASE_DENY) assert.ok(permissions.deny.includes(rule), rule)
  assert.ok(path.isAbsolute(DESK_REPO_TOOL) && fs.existsSync(DESK_REPO_TOOL))
})

test('permissions: a workspace reached through a link is protected under both of its paths', () => {
  const project = { id: 'alpha', profile: 'generic', mode: 'workspace', repoDir: '/home/you/repos', worktreeRoot: '/abs/tickets' }
  const { permissions } = buildSessionSettings(project, { realpath: () => '/var/home/you/repos' })
  for (const rule of ['Edit(//home/you/repos/**)', 'Write(//home/you/repos/**)', 'Edit(//var/home/you/repos/**)', 'Write(//var/home/you/repos/**)']) assert.ok(permissions.deny.includes(rule), rule)
  for (const rule of ['Read(//home/you/repos/**)', 'Read(//var/home/you/repos/**)']) assert.ok(permissions.allow.includes(rule), rule)
  assert.throws(() => buildSessionSettings(project, { realpath: () => '/mnt/my disk/repos' }), /cannot be protected/)
})

test('permissions: every other project is handed exactly the deny list it was handed before', () => {
  const { permissions } = buildSessionSettings({ id: 'beta', profile: 'generic', mode: 'worktree', repoDir: '/abs/repo' })
  assert.deepEqual(permissions.deny, [...BASE_DENY])
  assert.equal(permissions.allow.some((rule) => rule.includes('desk-repo') || rule.startsWith('Read(')), false)
})

test('permissions: a workspace folder that cannot be written as a rule stops the session rather than going unprotected', () => {
  assert.throws(() => buildSessionSettings({ id: 'alpha', profile: 'generic', mode: 'workspace', repoDir: '/abs/my repos (old)' }), /cannot be protected/)
})

test('rules: a workspace session is told where it is, how to bring a repository in, and what it must not edit', () => {
  const rules = buildSessionRules({ project: { id: 'alpha', name: 'Alpha', mode: 'workspace', repoDir: '/abs/repos', baseBranch: 'trunk' } })
  assert.match(rules, /folder made for this ticket/)
  assert.match(rules, /\/abs\/repos/)
  assert.ok(rules.includes(`${DESK_REPO_TOOL} add`))
  assert.match(rules, /never edit/i)
  assert.match(rules, /`cd NAME`/)
  assert.match(rules, /Never deploy, never push/)
  const direct = buildSessionRules({ project: { id: 'alpha', name: 'Alpha', mode: 'workspace', repoDir: '/abs/repos', baseBranch: 'trunk' }, direct: true })
  assert.ok(direct.includes(`${DESK_REPO_TOOL} add`))
})

test('rules: worktree and in-place sessions read word for word as before', () => {
  assert.match(buildSessionRules({ project: { name: 'Beta', mode: 'worktree' } }), /Stay inside this worktree\. Commit your work on its branch\./)
  assert.match(buildSessionRules({ project: { name: 'Beta', mode: 'in-place' } }), /never switch branch/)
  assert.doesNotMatch(buildSessionRules({ project: { name: 'Beta', mode: 'worktree' } }), /desk-repo/)
})

test('environment: a session is told which project it is, with every secret still blanked', () => {
  const env = sessionEnv({ projectsFile: '/cfg/projects.json' }, { id: 'alpha' }, { PATH: '/bin', SLACK_BOT_TOKEN: 'xoxb-real', JIRA_API_TOKEN: 'tok', TICKET_DESK_PROJECT: 'someone-else' })
  assert.equal(env.TICKET_DESK_PROJECT, 'alpha')
  assert.equal(env.TICKET_PROJECTS_FILE, '/cfg/projects.json')
  assert.deepEqual([env.SLACK_BOT_TOKEN, env.JIRA_API_TOKEN], ['', ''])
})

test('the repo tool: lists, brings a repository in, and says where it is', () => {
  const { tickets, file, repos } = workspace()
  const ticket = path.join(tickets, 'ABC-7')
  fs.mkdirSync(ticket, { recursive: true })
  const env = { TICKET_DESK_PROJECT: 'alpha', TICKET_PROJECTS_FILE: file }

  const before = tool(ticket, env, 'list')
  assert.equal(before.status, 0, before.stderr)
  assert.match(before.stdout, /api\s+not in this ticket/)

  const added = tool(ticket, env, 'add', 'api')
  assert.equal(added.status, 0, added.stderr)
  assert.match(added.stdout, /api is at .*ABC-7\/api, on ticket\/abc-7, cut from trunk/)
  assert.equal(git(path.join(ticket, 'api'), 'rev-parse', '--abbrev-ref', 'HEAD'), 'ticket/abc-7')
  assert.equal(git(path.join(repos, 'api'), 'rev-parse', '--abbrev-ref', 'HEAD'), 'trunk')

  // From inside a repository copy the ticket is still found.
  const after = tool(path.join(ticket, 'api'), env, 'list')
  assert.match(after.stdout, /api\s+in this ticket/)
  assert.match(after.stdout, /web\s+not in this ticket/)
})

test('the repo tool: refuses anything but a workspace ticket folder of the project it was started for', () => {
  const { tickets, file, root } = workspace()
  const ticket = path.join(tickets, 'ABC-7')
  fs.mkdirSync(ticket, { recursive: true })
  const env = { TICKET_DESK_PROJECT: 'alpha', TICKET_PROJECTS_FILE: file }
  const refused = (result, pattern) => { assert.notEqual(result.status, 0); assert.match(result.stderr, pattern) }

  refused(tool(root, env, 'add', 'api'), /not inside a ticket folder/)
  refused(tool(tickets, env, 'add', 'api'), /not inside a ticket folder/)
  refused(tool(ticket, env, 'add', '../api'), /not a name/)
  refused(tool(ticket, env, 'add', 'missing'), /not a repository of this workspace/)
  refused(tool(ticket, env, 'add'), /which repository/)
  refused(tool(ticket, env, 'remove', 'api'), /list or add/)
  refused(tool(ticket, { ...env, TICKET_DESK_PROJECT: 'beta' }, 'list'), /not a workspace project/)
  refused(tool(ticket, { ...env, TICKET_DESK_PROJECT: 'nobody' }, 'list'), /no project/)
  refused(tool(ticket, { TICKET_PROJECTS_FILE: file }, 'list'), /started by the desk/)
  // A folder that only looks like a ticket folder is not one.
  const fake = path.join(tickets, 'not a ticket')
  fs.mkdirSync(fake)
  refused(tool(fake, env, 'list'), /not inside a ticket folder/)
})

test('permissions: no session of any project may aim git at a repository it is not standing in', () => {
  for (const project of [{ id: 'a', profile: 'generic', mode: 'worktree', repoDir: '/abs/repo' }, { id: 'b', profile: 'node-web', mode: 'in-place', repoDir: '/abs/repo' }, { id: 'c', profile: 'generic', mode: 'workspace', repoDir: '/abs/repos' }]) {
    const { permissions, rejected } = buildSessionSettings(project)
    for (const rule of ['Bash(git -C*)', 'Bash(git * -C *)', 'Bash(git *--git-dir*)', 'Bash(git *--work-tree*)', 'Bash(git -c*)']) assert.ok(permissions.deny.includes(rule), `${project.id} ${rule}`)
    // The ordinary git commands of every profile are still allowed.
    for (const rule of ['Bash(git status:*)', 'Bash(git add:*)', 'Bash(git commit:*)']) assert.ok(permissions.allow.includes(rule), `${project.id} ${rule}`)
    assert.deepEqual(rejected, [])
  }
})

test('instructions: a project may keep its standing instructions in a file of the owner\'s, outside every repository', async () => {
  const { validateProjects, instructionsPath } = await import('../lib/projects.mjs')
  const base = { id: 'alpha', name: 'Alpha', channelId: 'C0123ABCD', repoDir: '/abs/repos', mode: 'workspace', worktreeRoot: '/abs/tickets', trustInstructions: true }
  const check = (overrides) => validateProjects([{ ...base, ...overrides }], { profileNames: ['generic'] })[0]
  assert.equal(instructionsPath(check({})), '/abs/repos/CLAUDE.md')
  assert.equal(instructionsPath(check({ instructionsFile: '/cfg/alpha.md' })), '/cfg/alpha.md')
  assert.throws(() => check({ instructionsFile: 'alpha.md' }), /instructionsFile must be an absolute path/)
  assert.throws(() => check({ instructionsFile: '/abs/tickets/ABC-1/notes.md' }), /where a session could rewrite it/)
  assert.throws(() => check({ instructionsFile: '/cfg/alpha.md', trustInstructions: false }), /trustInstructions/)
  // In a project worked on in place, the checkout itself is where the session writes.
  const inPlace = { id: 'beta', name: 'Beta', channelId: 'C0999ZZZZ', repoDir: '/abs/repo', mode: 'in-place', trustInstructions: true }
  assert.throws(() => validateProjects([{ ...inPlace, instructionsFile: '/abs/repo/docs/rules.md' }], { profileNames: ['generic'] }), /where a session could rewrite it/)
  assert.equal(instructionsPath(validateProjects([inPlace], { profileNames: ['generic'] })[0]), '/abs/repo/CLAUDE.md')
})
