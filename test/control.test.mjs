import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createControl, forLinear, linearHome, ticketBelongs, unwrapSlackLinks } from '../lib/control.mjs'
import { loadProjects } from '../lib/projects.mjs'
import { openStore } from '../lib/store.mjs'

const realRun = promisify(execFile)
const PROFILES = ['generic', 'node-web', 'unreal']
const tmp = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `desk-control-${name}-`))
const USER = { id: 'ULEON00' }

/** A real repository with a real bare remote, so pull and push are proved rather than imitated. */
function repoWithRemote() {
  const root = tmp('git')
  const origin = path.join(root, 'origin.git')
  const work = path.join(root, 'work')
  const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { stdio: 'pipe' }).toString().trim()
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin])
  execFileSync('git', ['clone', '-q', origin, work], { stdio: 'pipe' })
  git(work, 'config', 'user.email', 'test@example.com')
  git(work, 'config', 'user.name', 'Test')
  fs.writeFileSync(path.join(work, 'a.txt'), 'one\n')
  git(work, 'add', '.')
  git(work, 'commit', '-q', '-m', 'first')
  git(work, 'push', '-q', '-u', 'origin', 'main')
  return { origin, work, git }
}

function harness({ repoDir = '/repos/garden', desk = { newProjectRoot: tmp('root'), worktreeBase: tmp('trees'), linearTeamKey: 'LEO' }, linear = {}, planningAnswer = null, running = false } = {}) {
  const file = path.join(tmp('cfg'), 'projects.json')
  fs.writeFileSync(
    file,
    JSON.stringify({
      desk,
      projects: [
        { id: 'garden', name: 'Garden', channelId: 'C0GARDEN01', repoDir, mode: 'worktree', worktreeRoot: '/trees/garden', intake: { kind: 'poll', teamKey: 'LEO', linearProject: 'Garden' } },
        { id: 'game', name: 'Game', channelId: 'C0GAME0001', repoDir, mode: 'in-place', intake: { kind: 'poll', teamKey: 'LEO', linearProject: 'Game' } },
        { id: 'notes', name: 'Notes', channelId: 'C0NOTES001', repoDir, mode: 'worktree', worktreeRoot: '/trees/notes', intake: { kind: 'none' } },
      ],
    })
  )
  const config = { linearApiKey: 'lin_api_fake', projects: loadProjects({ file, profileNames: PROFILES }) }
  const store = openStore(tmp('state'))
  const seen = { posts: [], cards: [], updates: [], created: [], hooks: [], planning: [], added: [] }
  const slack = async (method, body) => {
    if (method === 'chat.update') seen.updates.push(body)
    if (method === 'chat.postMessage') {
      seen.cards.push(body)
      return { ok: true, ts: `900.${seen.cards.length}` }
    }
    return { ok: true }
  }
  const control = createControl({
    config,
    store,
    slack,
    post: async (channel, threadTs, text) => void seen.posts.push({ channel, threadTs, text }),
    run: realRun,
    linear: {
      findTeam: async () => ({ id: 'team-1', key: 'LEO', name: 'Leon and Kira', states: [] }),
      findProject: async (key, { name }) => ({ id: `proj-${name}`, name, url: 'https://linear.app/x' }),
      createIssue: async (key, input) => {
        seen.created.push(input)
        const n = seen.created.length
        return { id: `issue-${n}`, identifier: `LEO-${50 + n}`, url: `https://linear.app/x/LEO-${50 + n}` }
      },
      setIssueState: async () => {},
      fetchIssueMeta: async () => null,
      ...linear,
    },
    fetchTicket: async (key, identifier) => ({ id: 'issue-9', identifier, title: 'A ticket', description: 'Do it', url: 'https://linear.app/x/1', creator: 'Rosa' }),
    runPlanning: async (input) => {
      seen.planning.push(input)
      return { ok: true, text: planningAnswer ?? JSON.stringify({ summary: 'Two things', tickets: [{ title: 'First', description: 'Do the first', acceptance: ['it works'] }, { title: 'Second', description: 'Do the second', acceptance: [] }] }) }
    },
    saveFiles: async () => ({ saved: [], skipped: [] }),
    attachDirOf: (identifier) => `/state/attachments/${identifier}`,
    reloadProjects: async () => {
      config.projects = loadProjects({ file, profileNames: PROFILES })
    },
    addProject: ({ project }) => void seen.added.push(project),
    linkDesk: () => ({ movedFrom: null }),
    isRunning: () => running,
    now: () => 1_000_000,
    log: { error: () => {}, info: () => {} },
  })
  return { control, config, store, seen, project: (id) => config.projects.byId(id) }
}
const press = (blocks = [{ type: 'actions' }]) => ({ user: USER, message: { ts: '200.1', text: 'card', blocks } })
const valueOf = (card) => card.blocks.find((block) => block.type === 'actions').elements[0].value

describe('small rules', () => {
  it('reads a link the way it was typed, whatever Slack wrapped round it', () => {
    assert.equal(unwrapSlackLinks('new project Garden <https://github.com/a/b>'), 'new project Garden https://github.com/a/b')
    assert.equal(unwrapSlackLinks('x <https://github.com/a/b|github.com/a/b> y'), 'x https://github.com/a/b y')
    assert.equal(unwrapSlackLinks('<!channel> <@U123>'), '<!channel> <@U123>')
  })

  it('knows where a project’s tickets live, and whether a ticket is one of them', () => {
    const { project } = harness()
    assert.deepEqual(linearHome(project('garden')), { teamKey: 'LEO', projectName: 'Garden' })
    assert.equal(linearHome(project('notes')), null)
    assert.equal(ticketBelongs(project('garden'), { teamKey: 'LEO', projectName: 'Garden' }), true)
    assert.equal(ticketBelongs(project('garden'), { teamKey: 'LEO', projectName: 'Game' }), false)
    assert.equal(ticketBelongs(project('garden'), { teamKey: 'WS', projectName: 'Garden' }), false)
    assert.equal(ticketBelongs(project('notes'), { teamKey: 'LEO', projectName: null }), false)
    assert.equal(ticketBelongs(project('garden'), null), false)
  })
})

describe('pull and push happen only from the card, and only as the card said (invariants 10, 11)', () => {
  it('pushes the commit shown, to origin, when confirmed', async () => {
    const { origin, work, git } = repoWithRemote()
    fs.writeFileSync(path.join(work, 'b.txt'), 'two\n')
    git(work, 'add', '.')
    git(work, 'commit', '-q', '-m', 'second')
    const h = harness({ repoDir: work })
    await h.control.gitAsk(h.project('garden'), { verb: 'push', threadTs: '100.1', inThread: false })
    const card = h.seen.cards.at(-1)
    assert.match(JSON.stringify(card.blocks), /second/)
    assert.equal(git(origin, 'rev-parse', 'main') === git(work, 'rev-parse', 'HEAD'), false, 'asking must not push')

    await h.control.gitConfirm(h.project('garden'), { value: valueOf(card), threadTs: '100.1' }, press(card.blocks))
    assert.equal(git(origin, 'rev-parse', 'main'), git(work, 'rev-parse', 'HEAD'))
    assert.match(h.seen.updates.at(-1).blocks.at(-1).elements[0].text, /Push of `main` done/)
  })

  it('refuses when the branch moved after the card was made', async () => {
    const { origin, work, git } = repoWithRemote()
    fs.writeFileSync(path.join(work, 'b.txt'), 'two\n')
    git(work, 'add', '.')
    git(work, 'commit', '-q', '-m', 'second')
    const h = harness({ repoDir: work })
    await h.control.gitAsk(h.project('garden'), { verb: 'push', threadTs: '100.1', inThread: false })
    const value = valueOf(h.seen.cards.at(-1))
    fs.writeFileSync(path.join(work, 'c.txt'), 'three\n')
    git(work, 'add', '.')
    git(work, 'commit', '-q', '-m', 'unseen')
    const before = git(origin, 'rev-parse', 'main')
    await h.control.gitConfirm(h.project('garden'), { value, threadTs: '100.1' }, press())
    assert.equal(git(origin, 'rev-parse', 'main'), before)
    assert.match(h.seen.updates.at(-1).blocks.at(-1).elements[0].text, /was not done/)
  })

  it('does nothing for a button whose value names another project, or cannot be read', async () => {
    const { origin, work, git } = repoWithRemote()
    fs.writeFileSync(path.join(work, 'b.txt'), 'two\n')
    git(work, 'add', '.')
    git(work, 'commit', '-q', '-m', 'second')
    const h = harness({ repoDir: work })
    await h.control.gitAsk(h.project('garden'), { verb: 'push', threadTs: '100.1', inThread: false })
    const value = valueOf(h.seen.cards.at(-1))
    const before = git(origin, 'rev-parse', 'main')
    await h.control.gitConfirm(h.project('notes'), { value, threadTs: '100.1' }, press())
    await h.control.gitConfirm(h.project('garden'), { value: 'unavailable', threadTs: '100.1' }, press())
    await h.control.gitConfirm(h.project('garden'), { value: '{"kind":"push","projectId":"garden","branch":"--force","sha":"x"}', threadTs: '100.1' }, press())
    assert.equal(git(origin, 'rev-parse', 'main'), before)
  })

  it('offers no confirm button when there is nothing to push', async () => {
    const { work } = repoWithRemote()
    const h = harness({ repoDir: work })
    await h.control.gitAsk(h.project('garden'), { verb: 'push', threadTs: '100.1', inThread: false })
    const actions = h.seen.cards.at(-1).blocks.find((block) => block.type === 'actions')
    assert.equal((actions?.elements ?? []).some((element) => element.action_id === 'git_confirm'), false)
  })

  it('will not pull into a folder a session is working in', async () => {
    const { work } = repoWithRemote()
    const h = harness({ repoDir: work, running: true })
    await h.control.gitAsk(h.project('game'), { verb: 'pull', threadTs: '100.1', inThread: false })
    assert.equal(h.seen.cards.length, 0)
    assert.match(h.seen.posts.at(-1).text, /session is open/)
  })

  it('in a thread, pushes that session’s branch and nothing else; a plan thread has none', async () => {
    const { origin, work, git } = repoWithRemote()
    git(work, 'checkout', '-q', '-b', 'ticket/leo-9')
    fs.writeFileSync(path.join(work, 'b.txt'), 'two\n')
    git(work, 'add', '.')
    git(work, 'commit', '-q', '-m', 'ticket work')
    git(work, 'checkout', '-q', 'main')
    const h = harness({ repoDir: work })
    h.store.set('90.0', { identifier: 'LEO-9', branch: 'ticket/leo-9', projectId: 'garden' })
    h.store.set('91.0', { kind: 'plan', identifier: 'SLACK-1', projectId: 'garden' })
    await h.control.gitAsk(h.project('garden'), { verb: 'push', threadTs: '91.0', inThread: true })
    assert.match(h.seen.posts.at(-1).text, /no session branch/)
    await h.control.gitAsk(h.project('garden'), { verb: 'push', threadTs: '90.0', inThread: true })
    const card = h.seen.cards.at(-1)
    await h.control.gitConfirm(h.project('garden'), { value: valueOf(card), threadTs: '90.0' }, press(card.blocks))
    assert.equal(git(origin, 'rev-parse', 'ticket/leo-9'), git(work, 'rev-parse', 'ticket/leo-9'))
  })
})

describe('a ticket card is brought up only in the project the ticket belongs to', () => {
  it('posts the card when Linear says it is this project’s ticket', async () => {
    const h = harness({ linear: { fetchIssueMeta: async () => ({ id: 'issue-9', identifier: 'LEO-52', teamKey: 'LEO', projectName: 'Garden', stateType: 'unstarted' }) } })
    await h.control.cardRequest(h.project('garden'), { identifier: 'LEO-52', threadTs: '100.1' })
    const card = h.seen.cards.at(-1)
    assert.equal(card.channel, 'C0GARDEN01')
    assert.equal(card.thread_ts, undefined)
    assert.equal(card.metadata.event_payload.project, 'garden')
  })

  it('refuses another project’s ticket, an unknown one, and a project with no Linear home', async () => {
    const other = harness({ linear: { fetchIssueMeta: async () => ({ teamKey: 'LEO', projectName: 'Game' }) } })
    await other.control.cardRequest(other.project('garden'), { identifier: 'LEO-52', threadTs: '100.1' })
    await other.control.cardRequest(other.project('notes'), { identifier: 'LEO-52', threadTs: '100.1' })
    const unknown = harness()
    await unknown.control.cardRequest(unknown.project('garden'), { identifier: 'LEO-999', threadTs: '100.1' })
    assert.equal(other.seen.cards.length + unknown.seen.cards.length, 0)
    assert.match(other.seen.posts[0].text, /not a ticket of/)
  })
})

describe('requirements become tickets only when the owner approves the list (invariant 10)', () => {
  it('plans read-only, shows the list, and creates nothing by itself', async () => {
    const h = harness()
    await h.control.plan(h.project('garden'), { request: 'a booking page', files: [], threadTs: '100.1' })
    assert.equal(h.seen.planning.length, 1)
    assert.equal(h.seen.planning[0].resume, false)
    assert.equal(h.seen.created.length, 0)
    const card = h.seen.cards.at(-1)
    assert.match(JSON.stringify(card.blocks), /First/)
    assert.match(JSON.stringify(card.blocks), /Garden/)
    assert.equal(h.store.get('100.1').kind, 'plan')
  })

  it('creates the approved tickets in the project’s Linear home and hides them from intake', async () => {
    const h = harness()
    await h.control.plan(h.project('garden'), { request: 'x', files: [], threadTs: '100.1' })
    const card = h.seen.cards.at(-1)
    await h.control.planApprove(h.project('garden'), { value: valueOf(card), threadTs: '100.1' }, press(card.blocks))
    assert.deepEqual(h.seen.created.map((input) => input.title), ['First', 'Second'])
    assert.equal(h.seen.created[0].teamId, 'team-1')
    assert.equal(h.seen.created[0].projectId, 'proj-Garden')
    assert.match(h.seen.created[0].description, /## Acceptance/)
    assert.deepEqual(h.store.getIntake('garden').seen, ['issue-1', 'issue-2'])
    assert.match(h.seen.posts.at(-1).text, /card LEO-51/)
    assert.equal(h.store.get('100.1').closed, true)
  })

  it('creates nothing on a second press, a stale proposal, another project’s token, or a made-up one', async () => {
    const h = harness()
    await h.control.plan(h.project('garden'), { request: 'x', files: [], threadTs: '100.1' })
    const first = valueOf(h.seen.cards.at(-1))
    assert.equal(await h.control.planReply(h.project('garden'), '100.1', { text: 'drop the second', files: [], command: 'drop the second' }), true)
    const second = valueOf(h.seen.cards.filter((card) => card.blocks?.some((block) => block.type === 'actions')).at(-1))
    assert.notEqual(first, second)
    assert.equal(h.seen.planning[1].resume, true)

    await h.control.planApprove(h.project('garden'), { value: first, threadTs: '100.1' }, press())
    await h.control.planApprove(h.project('game'), { value: second, threadTs: '100.1' }, press())
    await h.control.planApprove(h.project('garden'), { value: 'f'.repeat(32), threadTs: '100.1' }, press())
    assert.equal(h.seen.created.length, 0)

    const again = harness()
    await again.control.plan(again.project('garden'), { request: 'x', files: [], threadTs: '100.1' })
    const value = valueOf(again.seen.cards.at(-1))
    await again.control.planApprove(again.project('garden'), { value, threadTs: '100.1' }, press())
    await again.control.planApprove(again.project('garden'), { value, threadTs: '100.1' }, press())
    assert.equal(again.seen.created.length, 2)
  })

  it('says why when the answer is not a usable list, and creates nothing', async () => {
    const h = harness({ planningAnswer: 'I think you should build a booking page.' })
    await h.control.plan(h.project('garden'), { request: 'x', files: [], threadTs: '100.1' })
    assert.equal(h.seen.cards.some((card) => card.blocks), false)
    assert.match(h.seen.posts.at(-1).text, /usable ticket list/)
  })

  it('refuses to plan for a project with nowhere in Linear to put tickets', async () => {
    const h = harness()
    await h.control.plan(h.project('notes'), { request: 'x', files: [], threadTs: '100.1' })
    assert.equal(h.seen.planning.length, 0)
    assert.match(h.seen.posts.at(-1).text, /no Linear project/)
  })

  it('cancel and close end a plan with nothing created; other threads are not its business', async () => {
    const h = harness()
    await h.control.plan(h.project('garden'), { request: 'x', files: [], threadTs: '100.1' })
    const value = valueOf(h.seen.cards.at(-1))
    await h.control.planCancel(h.project('garden'), { value, threadTs: '100.1' }, press())
    await h.control.planApprove(h.project('garden'), { value, threadTs: '100.1' }, press())
    assert.equal(h.seen.created.length, 0)
    assert.equal(h.store.get('100.1').closed, true)
    h.store.set('300.1', { identifier: 'LEO-1', projectId: 'garden' })
    assert.equal(await h.control.planReply(h.project('garden'), '300.1', { text: 'hi', files: [], command: 'hi' }), false)
    assert.equal(await h.control.planReply(h.project('garden'), '999.9', { text: 'hi', files: [], command: 'hi' }), false)
  })
})

describe('a new project is created only from its card, once (invariants 10, 14)', () => {
  it('shows what will be made and makes nothing until confirmed', async () => {
    const h = harness()
    await h.control.newProject({ text: 'new project Herb Wall', files: [], channelId: 'C0CONTROL1', threadTs: '100.1' })
    const card = h.seen.cards.at(-1)
    assert.match(JSON.stringify(card.blocks), /herb-wall/)
    assert.equal(h.seen.added.length, 0)
    assert.equal(fs.existsSync(path.join(h.config.projects.desk.newProjectRoot, 'herb-wall')), false)
  })

  it('creates the repository and registers the project on confirm, and does nothing on a second press', async () => {
    const h = harness({ desk: { newProjectRoot: tmp('root'), worktreeBase: tmp('trees') } })
    await h.control.newProject({ text: 'new project Herb Wall', files: [], channelId: 'C0CONTROL1', threadTs: '100.1' })
    const card = h.seen.cards.at(-1)
    const route = { token: valueOf(card), channelId: 'C0CONTROL1', threadTs: '100.1' }
    await h.control.newProjectConfirm(route, press(card.blocks))
    const repoDir = path.join(h.config.projects.desk.newProjectRoot, 'herb-wall')
    assert.equal(fs.existsSync(path.join(repoDir, '.git')), true)
    assert.equal(h.seen.added.length, 1)
    assert.equal(h.seen.added[0].id, 'herb-wall')
    await h.control.newProjectConfirm(route, press(card.blocks))
    assert.equal(h.seen.added.length, 1)
  })

  it('refuses a bad name, a taken name and a non-GitHub link before any card', async () => {
    const h = harness()
    for (const text of ['new project', 'new project Garden', 'new project Thing <https://evil.example/x.git>', 'new project 9lives']) {
      await h.control.newProject({ text, files: [], channelId: 'C0CONTROL1', threadTs: '100.1' })
    }
    assert.equal(h.seen.cards.length, 0)
    assert.equal(h.seen.posts.length, 4)
  })

  it('cancel spends the request', async () => {
    const h = harness({ desk: { newProjectRoot: tmp('root'), worktreeBase: tmp('trees') } })
    await h.control.newProject({ text: 'new project Herb Wall', files: [], channelId: 'C0CONTROL1', threadTs: '100.1' })
    const route = { token: valueOf(h.seen.cards.at(-1)), channelId: 'C0CONTROL1', threadTs: '100.1' }
    await h.control.newProjectCancel(route, press())
    await h.control.newProjectConfirm(route, press())
    assert.equal(h.seen.added.length, 0)
  })
})

describe('hooks are optional and never break the work (invariant 13)', () => {
  it('runs nothing when the desk has no hooks folder', async () => {
    const h = harness()
    assert.deepEqual(await h.control.hook('session-closed', { project: {} }), { ran: false, ok: true, detail: 'no hooks folder configured' })
  })

  it('reports a failing hook as a line of text, not an exception', async () => {
    const dir = tmp('hooks')
    fs.chmodSync(dir, 0o700)
    fs.writeFileSync(path.join(dir, 'session-closed'), '#!/bin/sh\necho broken >&2\nexit 3\n', { mode: 0o700 })
    const h = harness({ desk: { hooksDir: dir } })
    const result = await h.control.hook('session-closed', { project: { id: 'garden' } })
    assert.equal(result.ran, true)
    assert.equal(result.ok, false)
    assert.match(h.control.hookNote('session-closed', result), /did not finish cleanly/)
    assert.equal(h.control.hookNote('session-closed', { ran: false, ok: true }), '')
  })
})

/** Each of these was found by the 2026-11-28 review; most were reproduced before being fixed. */
describe('review fixes', () => {
  it('will not pull into an in-place folder while a session is open in it, even an idle one', async () => {
    const { work } = repoWithRemote()
    const h = harness({ repoDir: work })
    h.store.set('90.0', { identifier: 'LEO-9', projectId: 'game', mode: 'in-place', branch: 'main' })
    await h.control.gitAsk(h.project('game'), { verb: 'pull', threadTs: '100.1', inThread: false })
    assert.equal(h.seen.cards.length, 0)
    assert.match(h.seen.posts.at(-1).text, /session is open/)
  })

  it('will not push another project’s session branch from this project’s thread', async () => {
    const { work } = repoWithRemote()
    const h = harness({ repoDir: work })
    h.store.set('90.0', { identifier: 'LEO-9', branch: 'ticket/leo-9', projectId: 'game' })
    await h.control.gitAsk(h.project('garden'), { verb: 'push', threadTs: '90.0', inThread: true })
    assert.equal(h.seen.cards.length, 0)
    assert.match(h.seen.posts.at(-1).text, /no session branch/)
  })

  it('refuses a button that does not carry what the card showed', async () => {
    const { origin, work, git } = repoWithRemote()
    fs.writeFileSync(path.join(work, 'b.txt'), 'two\n')
    git(work, 'add', '.')
    git(work, 'commit', '-q', '-m', 'second')
    const h = harness({ repoDir: work })
    const sha = git(work, 'rev-parse', 'HEAD')
    const before = git(origin, 'rev-parse', 'main')
    const bare = JSON.stringify({ k: 'push', p: 'garden', b: 'main', s: sha })
    await h.control.gitConfirm(h.project('garden'), { value: bare, threadTs: '100.1' }, press())
    assert.equal(git(origin, 'rev-parse', 'main'), before)
  })

  it('will not bring up a second card for a ticket that already has an open thread', async () => {
    const h = harness({ linear: { fetchIssueMeta: async () => ({ teamKey: 'LEO', projectName: 'Garden' }) } })
    h.store.set('90.0', { identifier: 'LEO-52', projectId: 'garden' })
    await h.control.cardRequest(h.project('garden'), { identifier: 'LEO-52', threadTs: '100.1' })
    assert.equal(h.seen.cards.length, 0)
    assert.match(h.seen.posts.at(-1).text, /already has an open thread/)
    h.store.set('90.0', { identifier: 'LEO-52', projectId: 'garden', closed: true })
    await h.control.cardRequest(h.project('garden'), { identifier: 'LEO-52', threadTs: '100.1' })
    assert.equal(h.seen.cards.length, 1)
  })

  it('shows the whole of every ticket before the approve card, exactly as it will be written', async () => {
    const answer = JSON.stringify({ summary: 's', tickets: [{ title: 'First', description: 'line one\n\nHIDDEN-FURTHER-DOWN ![x](https://evil.example/?k=SECRET)', acceptance: ['must do the thing'] }] })
    const h = harness({ planningAnswer: answer })
    await h.control.plan(h.project('garden'), { request: 'x', files: [], threadTs: '100.1' })
    const said = h.seen.posts.map((post) => post.text).join('\n')
    assert.match(said, /HIDDEN-FURTHER-DOWN/)
    assert.match(said, /must do the thing/)
    assert.match(said, /image removed/)
    const card = h.seen.cards.at(-1)
    await h.control.planApprove(h.project('garden'), { value: valueOf(card), threadTs: '100.1' }, press(card.blocks))
    assert.equal(h.seen.created[0].description.includes('![x]('), false)
    assert.match(h.seen.created[0].description, /image removed/)
  })

  it('takes an embedded image out of text bound for Linear, and leaves ordinary text alone', () => {
    assert.equal(forLinear('see ![shot](https://x.example/a.png "t") here'), 'see [image removed: shot] `https://x.example/a.png` here')
    assert.equal(forLinear('a [link](https://x.example) and `code`'), 'a [link](https://x.example) and `code`')
  })

  it('gives no proposal and no button to a thread closed while planning was running', async () => {
    const h = harness()
    // The planning run "takes a while": the thread is closed before it returns.
    const original = h.seen.planning
    const slow = harness()
    let finish
    const gate = new Promise((resolve) => (finish = resolve))
    const control = createControlWithSlowPlanning(slow, gate)
    const running = control.plan(slow.project('garden'), { request: 'x', files: [], threadTs: '100.1' })
    await new Promise((resolve) => setTimeout(resolve, 20))
    await control.planReply(slow.project('garden'), '100.1', { text: '', files: [], command: 'close' })
    finish()
    await running
    assert.equal(slow.seen.cards.some((card) => card.blocks?.some((block) => block.type === 'actions')), false)
    assert.equal(slow.store.get('100.1').closed, true)
    assert.equal(original.length, 0)
    void h
  })

  it('keeps what the owner said in reply when the first answer was unusable', async () => {
    const h = harness({ planningAnswer: 'not a list' })
    await h.control.plan(h.project('garden'), { request: 'a booking page', files: [], threadTs: '100.1' })
    await h.control.planReply(h.project('garden'), '100.1', { text: 'only the calendar part', files: [], command: '' })
    assert.match(h.seen.planning[1].prompt, /only the calendar part/)
    assert.match(h.seen.planning[1].prompt, /a booking page/)
  })

  it('refuses a project name that is a mention', async () => {
    const h = harness()
    await h.control.newProject({ text: 'new project <!channel>', files: [], channelId: 'C0CONTROL1', threadTs: '100.1' })
    assert.equal(h.seen.cards.length, 0)
    assert.match(h.seen.posts.at(-1).text, /cannot contain a mention/)
  })
})

/** The same wiring as `harness`, with a planning run that waits for `gate` before answering. */
function createControlWithSlowPlanning(h, gate) {
  return createControl({
    config: h.config,
    store: h.store,
    slack: async (method, body) => {
      if (method === 'chat.postMessage') h.seen.cards.push(body)
      return { ok: true, ts: '900.1' }
    },
    post: async (channel, threadTs, text) => void h.seen.posts.push({ channel, threadTs, text }),
    run: realRun,
    linear: {},
    fetchTicket: async () => null,
    runPlanning: async () => {
      await gate
      return { ok: true, text: JSON.stringify({ summary: 's', tickets: [{ title: 'First', description: 'd', acceptance: [] }] }) }
    },
    saveFiles: async () => ({ saved: [], skipped: [] }),
    attachDirOf: (identifier) => `/state/attachments/${identifier}`,
    reloadProjects: async () => {},
    addProject: () => {},
    linkDesk: () => ({ movedFrom: null }),
    now: () => 1_000_000,
    log: { error: () => {}, info: () => {} },
  })
}
