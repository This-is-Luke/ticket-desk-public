import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildArchive } from '../lib/archive.mjs'
import { buildClaudeArgs } from '../lib/claude-runner.mjs'
import { loadConfig } from '../lib/config.mjs'
import { describeMerge, executeMerge } from '../lib/gitops.mjs'
import { BASE_DENY } from '../lib/profile.mjs'
import { validateProjects } from '../lib/projects.mjs'
import { routeInteraction, routeMessage } from '../lib/router.mjs'
import { HANDOVER_RULES, HANDOVER_SETTINGS, buildHandoverPrompt, buildWrapCard, cutHandover } from '../lib/wrap.mjs'

const run = promisify(execFile)
const SESSION = '0b6f4c1e-8f0a-4d3e-9c57-2a1d5e7b9f10'
const PROFILES = ['generic', 'node-web', 'unreal']
const TOKEN = 'a1'.repeat(16)

function repo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-wrap-'))
  const work = path.join(root, 'work')
  fs.mkdirSync(work)
  const git = (...args) => execFileSync('git', ['-C', work, ...args], { stdio: 'pipe' }).toString().trim()
  const commit = (name, content = `${name}\n`, file = `${name}.txt`) => {
    fs.writeFileSync(path.join(work, file), content)
    git('add', '.')
    git('commit', '-q', '-m', name)
    return git('rev-parse', 'HEAD')
  }
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'Test')
  commit('first')
  return { work, git, commit }
}

describe('merge: a session’s branch joins the main branch only as the card said', () => {
  it('describes what would be merged, without merging', async () => {
    const { work, git, commit } = repo()
    git('checkout', '-q', '-b', 'ticket/ws-7')
    const tip = commit('ticket work')
    git('checkout', '-q', 'main')
    const d = await describeMerge({ cwd: work, branch: 'ticket/ws-7', baseBranch: 'main', run })
    assert.equal(d.canMerge, true)
    assert.equal(d.branchSha, tip)
    assert.equal(d.baseSha, git('rev-parse', 'main'))
    assert.equal(d.fastForward, true)
    assert.equal(d.commits.length, 1)
    assert.match(d.commits[0], /ticket work$/)
    assert.match(d.diffStat, /1 file changed/)
    assert.equal(git('rev-parse', 'HEAD'), d.baseSha)
  })

  it('merges by fast-forward when it can, and with a merge commit when main has moved on', async () => {
    const ff = repo()
    ff.git('checkout', '-q', '-b', 'ticket/ws-7')
    const tip = ff.commit('ticket work')
    ff.git('checkout', '-q', 'main')
    let d = await describeMerge({ cwd: ff.work, branch: 'ticket/ws-7', baseBranch: 'main', run })
    let result = await executeMerge({ cwd: ff.work, branch: 'ticket/ws-7', baseBranch: 'main', expectedBranchSha: d.branchSha, expectedBaseSha: d.baseSha, run })
    assert.equal(result.ok, true, result.text)
    assert.equal(ff.git('rev-parse', 'main'), tip)

    const both = repo()
    both.git('checkout', '-q', '-b', 'ticket/ws-8')
    both.commit('ticket work')
    both.git('checkout', '-q', 'main')
    both.commit('main moved')
    d = await describeMerge({ cwd: both.work, branch: 'ticket/ws-8', baseBranch: 'main', run })
    assert.equal(d.fastForward, false)
    result = await executeMerge({ cwd: both.work, branch: 'ticket/ws-8', baseBranch: 'main', expectedBranchSha: d.branchSha, expectedBaseSha: d.baseSha, run })
    assert.equal(result.ok, true, result.text)
    assert.equal(both.git('rev-list', '--count', 'main'), '4')
    assert.match(both.git('log', '-1', '--format=%s'), /Merge ticket\/ws-8/)
    assert.equal(fs.existsSync(path.join(both.work, 'ticket work.txt')), true)
  })

  it('backs out completely when the two sides conflict', async () => {
    const { work, git, commit } = repo()
    git('checkout', '-q', '-b', 'ticket/ws-9')
    commit('theirs', 'theirs\n', 'same.txt')
    git('checkout', '-q', 'main')
    const base = commit('ours', 'ours\n', 'same.txt')
    const d = await describeMerge({ cwd: work, branch: 'ticket/ws-9', baseBranch: 'main', run })
    const result = await executeMerge({ cwd: work, branch: 'ticket/ws-9', baseBranch: 'main', expectedBranchSha: d.branchSha, expectedBaseSha: d.baseSha, run })
    assert.equal(result.ok, false)
    assert.match(result.text, /conflict/i)
    assert.equal(git('rev-parse', 'HEAD'), base)
    assert.equal(git('status', '--porcelain'), '')
    assert.equal(fs.readFileSync(path.join(work, 'same.txt'), 'utf8'), 'ours\n')
  })

  it('refuses when either side moved after the card, the checkout is elsewhere, or it holds uncommitted work', async () => {
    const { work, git, commit } = repo()
    git('checkout', '-q', '-b', 'ticket/ws-7')
    commit('ticket work')
    git('checkout', '-q', 'main')
    const d = await describeMerge({ cwd: work, branch: 'ticket/ws-7', baseBranch: 'main', run })
    const merge = (overrides = {}) => executeMerge({ cwd: work, branch: 'ticket/ws-7', baseBranch: 'main', expectedBranchSha: d.branchSha, expectedBaseSha: d.baseSha, run, ...overrides })

    assert.equal((await merge({ expectedBranchSha: 'b'.repeat(40) })).ok, false)
    assert.equal((await merge({ expectedBaseSha: 'b'.repeat(40) })).ok, false)
    assert.equal((await merge({ branch: '--force' })).ok, false)

    fs.writeFileSync(path.join(work, 'first.txt'), 'edited, not committed\n')
    assert.equal((await describeMerge({ cwd: work, branch: 'ticket/ws-7', baseBranch: 'main', run })).canMerge, false)
    assert.equal((await merge()).ok, false)
    git('checkout', '-q', '--', 'first.txt')

    git('checkout', '-q', '-b', 'side')
    const elsewhere = await describeMerge({ cwd: work, branch: 'ticket/ws-7', baseBranch: 'main', run })
    assert.equal(elsewhere.canMerge, false)
    assert.match(elsewhere.reason, /main/)
    assert.equal((await merge()).ok, false)
    assert.equal(git('rev-parse', 'main'), d.baseSha)
  })

  it('has nothing to merge when the branch added nothing, and refuses a repository with dangerous settings', async () => {
    const { work, git } = repo()
    git('branch', 'ticket/ws-1')
    const d = await describeMerge({ cwd: work, branch: 'ticket/ws-1', baseBranch: 'main', run })
    assert.equal(d.canMerge, false)
    assert.match(d.reason, /nothing to merge/i)
    git('config', 'core.fsmonitor', 'touch CANARY')
    await assert.rejects(describeMerge({ cwd: work, branch: 'ticket/ws-1', baseBranch: 'main', run }), /git settings/)
  })
})

describe('the handover is written by a session that can no longer change anything', () => {
  it('is read-only, like planning', () => {
    assert.deepEqual(HANDOVER_SETTINGS.permissions.allow, ['Read', 'Glob', 'Grep'])
    for (const rule of [...BASE_DENY, 'Bash', 'Edit', 'Write']) assert.ok(HANDOVER_SETTINGS.permissions.deny.includes(rule), rule)
    const args = buildClaudeArgs({ sessionId: SESSION, resume: true, planning: { settings: HANDOVER_SETTINGS, rules: HANDOVER_RULES } })
    assert.equal(args[args.indexOf('--permission-mode') + 1], 'default')
    assert.equal(args[args.indexOf('--resume') + 1], SESSION)
  })

  it('asks for the four things worth knowing later', () => {
    const prompt = buildHandoverPrompt({ identifier: 'WS-7' })
    for (const heading of ['What was done', 'Decisions', 'What is left', 'How to pick it up']) assert.match(prompt, new RegExp(heading))
    assert.match(prompt, /change nothing|do not change/i)
    // Found with a real session: it must be told the subject is its own work in this conversation.
    assert.match(prompt, /work you did in this conversation/)
    assert.match(prompt, /WS-7/)
    assert.match(HANDOVER_RULES, /handover/i)
  })

  it('keeps a runaway handover to a sensible length, and says it was cut', () => {
    assert.equal(cutHandover('short'), 'short')
    const cut = cutHandover('x'.repeat(20000))
    assert.ok(cut.length <= 8100)
    assert.match(cut, /cut/)
    assert.equal(cutHandover(undefined), '')
  })
})

describe('the wrap card says what finishing will do', () => {
  const project = { id: 'windowshop', name: 'WindowShop', repoDir: '/repos/ws', baseBranch: 'main', mode: 'worktree' }
  const session = { identifier: 'WS-7', branch: 'ticket/ws-7', mode: 'worktree' }
  const merge = { canMerge: true, branch: 'ticket/ws-7', base: 'main', commits: ['a1b2c3d fix <!channel>'], diffStat: ' 2 files changed', fastForward: true, reason: '' }
  const actionIds = (card) => card.blocks.filter((b) => b.type === 'actions').flatMap((b) => b.elements.map((e) => e.action_id))

  it('offers merge-and-close, close-without-merging and cancel when there is something to merge', () => {
    const card = buildWrapCard({ project, session, merge, value: TOKEN })
    assert.deepEqual(actionIds(card), ['wrap_merge', 'wrap_skip', 'wrap_cancel'])
    const text = JSON.stringify(card.blocks)
    assert.match(text, /ticket\/ws-7/)
    assert.match(text, /main/)
    assert.match(text, /\/repos\/ws/)
    assert.equal(text.includes('<!channel>'), false)
    assert.match(text, /does not push/i)
  })

  it('offers no merge button when there is nothing to merge or it cannot be done, and says why', () => {
    const card = buildWrapCard({ project, session, merge: { ...merge, canMerge: false, reason: 'the checkout holds uncommitted changes' }, value: TOKEN })
    assert.deepEqual(actionIds(card), ['wrap_skip', 'wrap_cancel'])
    assert.match(JSON.stringify(card.blocks), /uncommitted changes/)
  })

  it('for a project that works in its own folder, there is nothing to merge and it says so', () => {
    const card = buildWrapCard({ project: { ...project, mode: 'in-place' }, session: { ...session, mode: 'in-place', branch: 'main' }, merge: null, value: TOKEN })
    assert.deepEqual(actionIds(card), ['wrap_skip', 'wrap_cancel'])
    assert.match(JSON.stringify(card.blocks), /already in the project’s own folder|already in the project's own folder/)
  })
})

describe('the record leads with the handover', () => {
  it('puts it first, before the commits and the conversation, and says what was merged', () => {
    const text = buildArchive({
      session: { identifier: 'WS-7', sessionId: SESSION, dir: '/trees/WS-7', branch: 'ticket/ws-7', direct: false },
      card: { title: 'Fix the contact page', url: '' },
      closedAt: '2026-11-28T16:00:00.000Z',
      commits: ['a1b2c3d fix'],
      diffStat: '1 file changed',
      worktree: { removed: true },
      messages: [{ ts: '1795850060.000200', user: 'ULEON', text: 'please fix it' }],
      approverIds: ['ULEON'],
      handover: '### What was done\nFixed the number.',
      merged: 'Merged ticket/ws-7 into main (fast-forward).',
    })
    const handover = text.indexOf('## Handover')
    assert.ok(handover > 0 && handover < text.indexOf('## What was committed'))
    assert.match(text, /Fixed the number\./)
    assert.match(text, /Merged ticket\/ws-7 into main/)
  })

  it('is unchanged for a plain close', () => {
    const text = buildArchive({
      session: { identifier: 'WS-7', sessionId: SESSION, dir: '/trees/WS-7', branch: 'ticket/ws-7', direct: false },
      card: null, closedAt: '2026-11-28T16:00:00.000Z', commits: [], diffStat: '', worktree: { removed: true },
      messages: [{ ts: '1795850060.000200', user: 'ULEON', text: 'hello' }], approverIds: ['ULEON'],
    })
    assert.equal(text.includes('## Handover'), false)
    assert.equal(text.includes('Merged'), false)
  })
})

describe('wrap is a thread command and its buttons belong to the project’s approver', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'desk-wrap-cfg-')), 'projects.json')
  fs.writeFileSync(file, JSON.stringify({ projects: [{ id: 'windowshop', name: 'WindowShop', channelId: 'C0WINDOWSH', repoDir: '/repos/ws', mode: 'worktree', worktreeRoot: '/trees/ws', intake: { kind: 'none' } }] }))
  const config = loadConfig({ SLACK_APP_TOKEN: 'xapp-1-test', SLACK_BOT_TOKEN: 'xoxb-test', SLACK_ALLOWED_USER_IDS: 'ULEON00', TICKET_PROJECTS_FILE: file })
  const message = (overrides = {}) => ({ type: 'message', channel: 'C0WINDOWSH', user: 'ULEON00', ts: '100.2', thread_ts: '90.0', text: 'wrap', ...overrides })

  it('is `wrap` as a reply; at the top of a channel it is an ordinary request', () => {
    assert.deepEqual(routeMessage(config, message(), { botId: 'B0' }), { kind: 'wrap', threadTs: '90.0', projectId: 'windowshop' })
    assert.equal(routeMessage(config, message({ text: ' Wrap ' }), { botId: 'B0' }).kind, 'wrap')
    assert.equal(routeMessage(config, message({ text: 'wrap the gift section in a border' }), { botId: 'B0' }).kind, 'chat')
    assert.equal(routeMessage(config, message({ thread_ts: undefined }), { botId: 'B0' }).kind, 'direct')
    assert.deepEqual(routeMessage(config, message({ user: 'UMUM000' }), { botId: 'B0' }), { kind: 'ignore' })
  })

  it('routes its three buttons with their token, and refuses anyone else and anything that is not a token', () => {
    const press = (actionId, overrides = {}) => routeInteraction(config, { type: 'block_actions', user: { id: 'ULEON00' }, channel: { id: 'C0WINDOWSH' }, message: { ts: '200.1', thread_ts: '90.0' }, actions: [{ action_id: actionId, value: TOKEN }], ...overrides })
    assert.deepEqual(press('wrap_merge'), { kind: 'wrap-merge', value: TOKEN, messageTs: '200.1', threadTs: '90.0', projectId: 'windowshop' })
    assert.equal(press('wrap_skip').kind, 'wrap-skip')
    assert.equal(press('wrap_cancel').kind, 'wrap-cancel')
    assert.equal(press('wrap_merge', { user: { id: 'UMUM000' } }).kind, 'denied')
  })
})

describe('a project’s own standing instructions reach its sessions only when the owner says so', () => {
  const PROJECT = { id: 'dawn-maps', name: 'Dawn Maps', channelId: null, repoDir: '/repos/dawn-maps', mode: 'in-place', intake: { kind: 'none' } }

  it('is off unless asked for', () => {
    assert.equal(validateProjects([PROJECT], { profileNames: PROFILES })[0].trustInstructions, false)
    assert.equal(validateProjects([{ ...PROJECT, trustInstructions: true }], { profileNames: PROFILES })[0].trustInstructions, true)
    assert.throws(() => validateProjects([{ ...PROJECT, trustInstructions: 'yes' }], { profileNames: PROFILES }), /trustInstructions/)
  })

  it('adds them after the desk’s own rules, which still come first and still bind', () => {
    const args = buildClaudeArgs({ sessionId: SESSION, resume: false, project: { ...PROJECT, profile: 'generic', trustInstructions: true }, instructions: 'Never close the editor with a bare kill.' })
    const rules = args[args.indexOf('--append-system-prompt') + 1]
    assert.match(rules, /Never close the editor with a bare kill\./)
    assert.ok(rules.indexOf('Never deploy') < rules.indexOf('Never close the editor'))
    assert.match(rules, /cannot loosen|do not override/i)
  })

  it('ignores them for a project that has not asked, and never gives them to a read-only session', () => {
    const untrusted = buildClaudeArgs({ sessionId: SESSION, resume: false, project: { ...PROJECT, profile: 'generic', trustInstructions: false }, instructions: 'SECRET RULE' })
    assert.equal(untrusted.join(' ').includes('SECRET RULE'), false)
    const planning = buildClaudeArgs({ sessionId: SESSION, resume: false, project: { ...PROJECT, trustInstructions: true }, instructions: 'SECRET RULE', planning: { settings: HANDOVER_SETTINGS, rules: HANDOVER_RULES } })
    assert.equal(planning.join(' ').includes('SECRET RULE'), false)
  })

  it('cuts very long instructions rather than refusing to start', () => {
    const args = buildClaudeArgs({ sessionId: SESSION, resume: false, project: { ...PROJECT, profile: 'generic', trustInstructions: true }, instructions: 'x'.repeat(100000) })
    assert.ok(args[args.indexOf('--append-system-prompt') + 1].length < 30000)
  })

  it('no session may rewrite those instructions for the next one', () => {
    for (const rule of ['Edit(CLAUDE.md)', 'Write(CLAUDE.md)', 'Edit(**/CLAUDE.md)', 'Write(**/CLAUDE.md)']) assert.ok(BASE_DENY.includes(rule), rule)
  })
})
