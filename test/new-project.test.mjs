import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { validateProjects } from '../lib/projects.mjs'
import { DEFAULT_PROFILE_NAMES } from '../lib/config.mjs'
import {
  parseNewProject,
  planNewProject,
  buildNewProjectCard,
  executeNewProject,
} from '../lib/new-project.mjs'

const execFileAsync = promisify(execFile)

/** The emitted entry must load: run the real validator over it every time one is produced. */
function assertLoads(project) {
  const [loaded] = validateProjects([project], { profileNames: DEFAULT_PROFILE_NAMES })
  assert.equal(loaded.id, project.id)
  return loaded
}

describe('new project: parseNewProject', () => {
  it('takes a name with spaces and capitals, and derives the id', () => {
    assert.deepEqual(parseNewProject('new project Dawn Maps'), {
      ok: true,
      name: 'Dawn Maps',
      id: 'dawn-maps',
      gitUrl: null,
    })
    assert.deepEqual(parseNewProject('  New PROJECT   My    Big   App  '), {
      ok: true,
      name: 'My Big App',
      id: 'my-big-app',
      gitUrl: null,
    })
  })

  it('turns punctuation and unicode into single dashes and trims them', () => {
    const parsed = parseNewProject('new project Café & Crème!')
    assert.equal(parsed.ok, true)
    assert.equal(parsed.name, 'Café & Crème!')
    assert.equal(parsed.id, 'caf-cr-me')
    assert.equal(parseNewProject('new project --Rocket--- Lab..').id, undefined)
    assert.equal(parseNewProject('new project __Rocket___ Lab..').id, 'rocket-lab')
  })

  it('refuses a name that leaves no usable id, rather than inventing one', () => {
    for (const name of ['日本語', '!!!', '— —']) {
      const parsed = parseNewProject(`new project ${name}`)
      assert.equal(parsed.ok, false, name)
      assert.match(parsed.reason, /letter/)
    }
  })

  it('refuses an id that would start with a digit, and says so', () => {
    const parsed = parseNewProject('new project 3D Printer')
    assert.equal(parsed.ok, false)
    assert.match(parsed.reason, /start with a letter/)
    assert.equal(parseNewProject('new project 3D Printer').id, undefined)
  })

  it('refuses an over-long name or id', () => {
    const longId = parseNewProject(`new project ${'a'.repeat(32)}`)
    assert.equal(longId.ok, false)
    assert.match(longId.reason, /31/)
    assert.equal(parseNewProject(`new project ${'a'.repeat(31)}`).ok, true)
    const longName = parseNewProject(`new project a${'!'.repeat(200)}`)
    assert.equal(longName.ok, false)
    assert.match(longName.reason, /80/)
  })

  it('refuses an empty name', () => {
    for (const text of ['new project', 'new project   ', 'NEW PROJECT\n']) {
      const parsed = parseNewProject(text)
      assert.equal(parsed.ok, false, JSON.stringify(text))
      assert.match(parsed.reason, /name/)
    }
  })

  it('refuses anything that is not a new project request', () => {
    for (const text of ['new projectile x', 'please new project x', 'new  proj x', '', null, undefined, 42]) {
      assert.equal(parseNewProject(text).ok, false, String(text))
    }
  })

  it('accepts one GitHub URL in either form, after the name', () => {
    for (const url of [
      'https://github.com/example-org/dawn-maps',
      'https://github.com/example-org/dawn-maps.git',
      'git@github.com:example-org/dawn-maps.git',
      'git@github.com:some.org_1/repo-name',
    ]) {
      const parsed = parseNewProject(`new project Dawn Maps ${url}`)
      assert.deepEqual(parsed, { ok: true, name: 'Dawn Maps', id: 'dawn-maps', gitUrl: url }, url)
    }
  })

  it('refuses two URLs', () => {
    const parsed = parseNewProject(
      'new project Dawn Maps https://github.com/a/b https://github.com/c/d'
    )
    assert.equal(parsed.ok, false)
    assert.match(parsed.reason, /one git URL/)
  })

  it('refuses a URL that is not last', () => {
    const parsed = parseNewProject('new project https://github.com/a/b Dawn Maps')
    assert.equal(parsed.ok, false)
  })

  it('refuses the whole request for any other URL, path or option, never dropping it', () => {
    const refused = [
      'http://github.com/a/b',
      'https://gitlab.com/a/b',
      'https://github.com.evil.com/a/b',
      'https://evil.com/github.com/a/b',
      'https://github.com@evil.com/a/b',
      'HTTPS://GITHUB.COM/a/b',
      'ssh://git@github.com/a/b',
      'git://github.com/a/b',
      'file:///tmp/repo',
      '/tmp/repo',
      './repo',
      '../repo',
      '~/repo',
      'C:\\repos\\x',
      '--upload-pack=touch',
      '--upload-pack=/tmp/evil',
      '-u',
      'https://user:pass@github.com/a/b',
      'https://token@github.com/a/b',
      'https://github.com/../b',
      'https://github.com/a/..',
      'https://github.com/a/b..c',
      'https://github.com/a/.',
      'https://github.com/a/.git',
      'https://github.com/a/b/c',
      'https://github.com/a/b/',
      'https://github.com/a',
      'https://github.com/a/b?ref=x',
      'https://github.com/a/b#frag',
      'https://github.com/a/b%2F..',
      '<https://github.com/a/b>',
      'git@github.com:a/../b',
      'git@github.com:../b',
      'git@github.com:a/b/c',
      'git@evil.com:a/b',
      'github.com:a/b',
      'evil@github.com:a/b',
    ]
    for (const url of refused) {
      const parsed = parseNewProject(`new project Dawn Maps ${url}`)
      assert.equal(parsed.ok, false, url)
      assert.equal(typeof parsed.reason, 'string', url)
      assert.equal(parsed.gitUrl, undefined, url)
    }
  })
})

const DESK = {
  newProjectRoot: '/srv/new',
  worktreeBase: '/srv/trees',
  linearTeamKey: 'LEO',
  github: { owner: 'example-org', create: true },
}
const REGISTRY = { all: [{ id: 'windowshop', name: 'WindowShop' }, { id: 'wc2', name: 'Dawn Maps Two' }] }
const NO_FOLDERS = { existsSync: () => false }
const request = (text) => parseNewProject(text)

describe('new project: planNewProject', () => {
  it('plans a fresh repository with GitHub, Linear and a channel', () => {
    assert.deepEqual(
      planNewProject({ request: request('new project Dawn Maps'), desk: DESK, registry: REGISTRY, fsImpl: NO_FOLDERS }),
      {
        ok: true,
        plan: {
          id: 'dawn-maps',
          name: 'Dawn Maps',
          repoDir: path.join('/srv/new', 'dawn-maps'),
          worktreeRoot: path.join('/srv/trees', 'dawn-maps'),
          baseBranch: 'main',
          source: 'init',
          gitUrl: null,
          profile: 'generic',
          linear: { teamKey: 'LEO', projectName: 'Dawn Maps' },
          channelName: 'dawn-maps',
          github: { owner: 'example-org', repo: 'dawn-maps' },
        },
      }
    )
  })

  it('plans a clone without GitHub creation, and uses the desk profile', () => {
    const result = planNewProject({
      request: request('new project Dawn Maps https://github.com/a/b.git'),
      desk: { ...DESK, defaultProfile: 'node-web' },
      registry: REGISTRY,
      fsImpl: NO_FOLDERS,
    })
    assert.equal(result.ok, true)
    assert.equal(result.plan.source, 'clone')
    assert.equal(result.plan.gitUrl, 'https://github.com/a/b.git')
    assert.equal(result.plan.github, null)
    assert.equal(result.plan.profile, 'node-web')
  })

  it('leaves GitHub and Linear out when the desk does not ask for them', () => {
    const desk = { newProjectRoot: '/srv/new', worktreeBase: '/srv/trees', github: { owner: 'x', create: false } }
    const result = planNewProject({ request: request('new project Dawn Maps'), desk, registry: REGISTRY, fsImpl: NO_FOLDERS })
    assert.equal(result.plan.github, null)
    assert.equal(result.plan.linear, null)
    const bare = planNewProject({
      request: request('new project Dawn Maps'),
      desk: { newProjectRoot: '/srv/new', worktreeBase: '/srv/trees' },
      registry: REGISTRY,
      fsImpl: NO_FOLDERS,
    })
    assert.equal(bare.plan.github, null)
  })

  it('names the setting to add when a folder setting is missing or relative', () => {
    const cases = [
      [{ ...DESK, newProjectRoot: undefined }, /desk\.newProjectRoot/],
      [{ ...DESK, worktreeBase: undefined }, /desk\.worktreeBase/],
      [{ ...DESK, newProjectRoot: 'relative/dir' }, /desk\.newProjectRoot/],
      [{ ...DESK, worktreeBase: '' }, /desk\.worktreeBase/],
      [null, /desk\.newProjectRoot/],
      [undefined, /desk\.newProjectRoot/],
    ]
    for (const [desk, pattern] of cases) {
      const result = planNewProject({ request: request('new project Dawn Maps'), desk, registry: REGISTRY, fsImpl: NO_FOLDERS })
      assert.equal(result.ok, false)
      assert.match(result.reason, pattern)
    }
  })

  it('names the setting to fix when GitHub creation has no usable owner', () => {
    const result = planNewProject({
      request: request('new project Dawn Maps'),
      desk: { ...DESK, github: { create: true } },
      registry: REGISTRY,
      fsImpl: NO_FOLDERS,
    })
    assert.equal(result.ok, false)
    assert.match(result.reason, /desk\.github\.owner/)
  })

  it('refuses a taken id, and a taken name whatever its case', () => {
    const byId = planNewProject({ request: request('new project Window-Shop!'), desk: DESK, registry: { all: [{ id: 'window-shop', name: 'Other' }] }, fsImpl: NO_FOLDERS })
    assert.equal(byId.ok, false)
    assert.match(byId.reason, /window-shop/)
    const byName = planNewProject({ request: request('new project dawn maps two'), desk: DESK, registry: REGISTRY, fsImpl: NO_FOLDERS })
    assert.equal(byName.ok, false)
    assert.match(byName.reason, /name/)
  })

  it('refuses when the folder already exists, checking exactly that folder', () => {
    const checked = []
    const fsImpl = { existsSync: (dir) => (checked.push(dir), true) }
    const result = planNewProject({ request: request('new project Dawn Maps'), desk: DESK, registry: REGISTRY, fsImpl })
    assert.equal(result.ok, false)
    assert.match(result.reason, /already exists/)
    assert.deepEqual(checked, [path.join('/srv/new', 'dawn-maps')])
  })

  it('passes a refused request on with its own reason', () => {
    const refused = request('new project 3D')
    assert.deepEqual(planNewProject({ request: refused, desk: DESK, registry: REGISTRY, fsImpl: NO_FOLDERS }), refused)
  })
})

const PLAN = planNewProject({ request: request('new project Dawn Maps'), desk: DESK, registry: REGISTRY, fsImpl: NO_FOLDERS }).plan

describe('new project: buildNewProjectCard', () => {
  it('lists what will be created, in order, and carries the value on both buttons', () => {
    const card = buildNewProjectCard({ plan: PLAN, value: 'tok123' })
    const text = card.blocks.filter((block) => block.type === 'section').map((block) => block.text.text).join('\n')
    const order = [PLAN.repoDir, 'private GitHub repository', 'Linear project', '#dawn-maps', 'project list']
    let last = -1
    for (const marker of order) {
      const at = text.indexOf(marker)
      assert.ok(at > last, `${marker} out of order in:\n${text}`)
      last = at
    }
    const buttons = card.blocks.find((block) => block.type === 'actions').elements
    assert.deepEqual(
      buttons.map((button) => [button.action_id, button.value]),
      [
        ['new_project_confirm', 'tok123'],
        ['new_project_cancel', 'tok123'],
      ]
    )
    assert.equal(typeof card.text, 'string')
  })

  it('says a clone is a clone and leaves GitHub creation and Linear out when they are not planned', () => {
    const card = buildNewProjectCard({
      plan: { ...PLAN, source: 'clone', gitUrl: 'https://github.com/a/b', github: null, linear: null },
      value: 'v',
    })
    const all = JSON.stringify(card)
    assert.match(all, /https:\/\/github.com\/a\/b/)
    assert.doesNotMatch(all, /private GitHub/)
    assert.doesNotMatch(all, /Linear project/)
  })

  it('cannot be made to ping or break out by a hostile name', () => {
    const name = '<!channel> & <@U0123ABC|you> `x` *y*'
    const card = buildNewProjectCard({ plan: { ...PLAN, name, linear: { teamKey: 'LEO', projectName: name } }, value: 'v' })
    const all = JSON.stringify(card)
    assert.doesNotMatch(all, /<!channel>/)
    assert.doesNotMatch(all, /<@U0123ABC/)
    assert.match(all, /&lt;!channel&gt; &amp; &lt;@U0123ABC\|you&gt;/)
  })
})

/** Fakes for every outside effect, each one recording what it was asked. */
function fakeDeps(overrides = {}) {
  const calls = { run: [], slack: [], linear: [], added: [], removed: [], written: [] }
  const deps = {
    run: async (file, args) => {
      calls.run.push([file, ...args])
      if (args.includes('config')) return { stdout: 'Someone\n', stderr: '' }
      if (args.includes('symbolic-ref')) return { stdout: 'main\n', stderr: '' }
      return { stdout: '', stderr: '' }
    },
    fsImpl: {
      existsSync: () => false,
      writeFileSync: (file, data) => calls.written.push([file, String(data)]),
      rmSync: (...args) => calls.removed.push(['rmSync', ...args]),
      rmdirSync: (...args) => calls.removed.push(['rmdirSync', ...args]),
      unlinkSync: (...args) => calls.removed.push(['unlinkSync', ...args]),
      renameSync: (...args) => calls.removed.push(['renameSync', ...args]),
    },
    apiKey: 'lin_api_key',
    linear: {
      findTeam: async (apiKey, teamKey) => {
        calls.linear.push(['findTeam', apiKey, teamKey])
        return { id: 'team-1', key: teamKey, name: 'Leon', states: [] }
      },
      findProject: async (apiKey, query) => {
        calls.linear.push(['findProject', query])
        return null
      },
      createProject: async (apiKey, input) => {
        calls.linear.push(['createProject', input])
        return { id: 'proj-1', name: input.name, url: 'https://linear.app/p/1' }
      },
    },
    slack: async (method, body) => {
      calls.slack.push([method, body])
      if (method === 'conversations.create') return { ok: true, channel: { id: 'C0NEWPROJ1' } }
      return { ok: true }
    },
    approverId: 'U0LEON123',
    addProject: async ({ project }) => {
      calls.added.push(project)
      assertLoads(project)
    },
    ...overrides,
  }
  return { deps, calls }
}

const stepNames = (result) => result.steps.map((step) => step.name)
const step = (result, name) => result.steps.find((entry) => entry.name === name)

describe('new project: executeNewProject with fakes', () => {
  it('runs every step in order and registers a linked project with poll intake', async () => {
    const { deps, calls } = fakeDeps()
    const result = await executeNewProject({ plan: PLAN, deps })
    assert.deepEqual(stepNames(result), ['repository', 'github', 'linear', 'channel', 'registered'])
    for (const entry of result.steps) assert.equal(entry.ok, true, `${entry.name}: ${entry.detail}`)
    assert.deepEqual(result.project, {
      id: 'dawn-maps',
      name: 'Dawn Maps',
      channelId: 'C0NEWPROJ1',
      repoDir: PLAN.repoDir,
      mode: 'worktree',
      worktreeRoot: PLAN.worktreeRoot,
      baseBranch: 'main',
      intake: { kind: 'poll', teamKey: 'LEO', linearProject: 'Dawn Maps' },
      profile: 'generic',
    })
    assert.deepEqual(calls.added, [result.project])
    assertLoads(result.project)
    assert.deepEqual(
      calls.run.filter(([file]) => file === 'gh'),
      [['gh', 'repo', 'create', 'example-org/dawn-maps', '--private', '--source', PLAN.repoDir, '--remote', 'origin']]
    )
    assert.deepEqual(calls.slack, [
      // Private since the 2026-11-28 review: session output and diffs are not for the whole workspace.
      ['conversations.create', { name: 'dawn-maps', is_private: true }],
      ['conversations.invite', { channel: 'C0NEWPROJ1', users: 'U0LEON123' }],
    ])
    assert.deepEqual(calls.linear.map(([name]) => name), ['findTeam', 'findProject', 'createProject'])
    assert.deepEqual(calls.removed, [])
  })

  it('never runs a shell: every command is a program and an argument array', async () => {
    const { deps, calls } = fakeDeps()
    await executeNewProject({ plan: PLAN, deps })
    for (const [file] of calls.run) assert.ok(['git', 'gh'].includes(file), file)
  })

  it('skips the github step when the plan has none, and never calls gh', async () => {
    const { deps, calls } = fakeDeps()
    const result = await executeNewProject({ plan: { ...PLAN, github: null }, deps })
    assert.equal(step(result, 'github').ok, true)
    assert.equal(step(result, 'github').skipped, true)
    assert.equal(calls.run.some(([file]) => file === 'gh'), false)
    assertLoads(result.project)
  })

  it('stops everything when the repository step fails, and deletes nothing', async () => {
    const run = async (file, args) => {
      throw Object.assign(new Error('git failed'), { stderr: 'fatal: cannot mkdir' })
    }
    const { deps, calls } = fakeDeps({ run })
    const result = await executeNewProject({ plan: PLAN, deps })
    assert.deepEqual(stepNames(result), ['repository'])
    assert.equal(result.steps[0].ok, false)
    assert.match(result.steps[0].detail, /cannot mkdir/)
    assert.equal(result.project, null)
    assert.deepEqual(calls.slack, [])
    assert.deepEqual(calls.linear, [])
    assert.deepEqual(calls.added, [])
    assert.deepEqual(calls.removed, [])
  })

  it('refuses to touch a folder that appeared since the card was posted', async () => {
    const { deps, calls } = fakeDeps()
    deps.fsImpl.existsSync = () => true
    const result = await executeNewProject({ plan: PLAN, deps })
    assert.deepEqual(stepNames(result), ['repository'])
    assert.match(result.steps[0].detail, /already exists/)
    assert.deepEqual(calls.run, [])
    assert.equal(result.project, null)
  })

  it('keeps going when GitHub fails', async () => {
    const { deps, calls } = fakeDeps()
    const inner = deps.run
    deps.run = async (file, args, options) => {
      if (file === 'gh') throw Object.assign(new Error('gh failed'), { stderr: 'HTTP 422: name already exists' })
      return inner(file, args, options)
    }
    const result = await executeNewProject({ plan: PLAN, deps })
    assert.equal(step(result, 'github').ok, false)
    assert.match(step(result, 'github').detail, /already exists/)
    assert.equal(step(result, 'registered').ok, true)
    assert.equal(result.project.channelId, 'C0NEWPROJ1')
    assertLoads(result.project)
    assert.deepEqual(calls.removed, [])
  })

  it('registers with no intake when Linear fails', async () => {
    const { deps, calls } = fakeDeps()
    deps.linear.findTeam = async () => {
      throw new Error('Linear request failed: team not found')
    }
    const result = await executeNewProject({ plan: PLAN, deps })
    assert.equal(step(result, 'linear').ok, false)
    assert.match(step(result, 'linear').detail, /team not found/)
    assert.deepEqual(result.project.intake, { kind: 'none' })
    assert.equal(step(result, 'channel').ok, true)
    assert.equal(step(result, 'registered').ok, true)
    assertLoads(result.project)
    assert.deepEqual(calls.removed, [])
  })

  it('reuses a Linear project of that name rather than making a second', async () => {
    const { deps, calls } = fakeDeps()
    deps.linear.findProject = async (apiKey, query) => {
      calls.linear.push(['findProject', query])
      return { id: 'proj-old', name: 'Dawn Maps', url: 'https://linear.app/p/old' }
    }
    const result = await executeNewProject({ plan: PLAN, deps })
    assert.deepEqual(calls.linear.map(([name]) => name), ['findTeam', 'findProject'])
    assert.deepEqual(calls.linear[1][1], { teamId: 'team-1', name: 'Dawn Maps' })
    assert.match(step(result, 'linear').detail, /existing/)
    assert.deepEqual(result.project.intake, { kind: 'poll', teamKey: 'LEO', linearProject: 'Dawn Maps' })
    assertLoads(result.project)
  })

  it('skips Linear with a reason when there is no key or no team key', async () => {
    for (const variant of [{ apiKey: '' }, { plan: { ...PLAN, linear: null } }]) {
      const { deps, calls } = fakeDeps(variant.apiKey !== undefined ? { apiKey: variant.apiKey } : {})
      const result = await executeNewProject({ plan: variant.plan ?? PLAN, deps })
      const linear = step(result, 'linear')
      assert.equal(linear.ok, true)
      assert.equal(linear.skipped, true)
      assert.match(linear.detail, /\S/)
      assert.deepEqual(calls.linear, [])
      assert.deepEqual(result.project.intake, { kind: 'none' })
      assertLoads(result.project)
    }
  })

  it('leaves the project unlinked and says how to link it on missing_scope or name_taken', async () => {
    for (const code of ['missing_scope', 'name_taken']) {
      const { deps, calls } = fakeDeps()
      deps.slack = async (method, body) => {
        calls.slack.push([method, body])
        throw new Error(`Slack ${method} failed: ${code}`)
      }
      const result = await executeNewProject({ plan: PLAN, deps })
      const channel = step(result, 'channel')
      assert.equal(channel.ok, false, code)
      assert.match(channel.detail, /link dawn-maps/, code)
      assert.match(channel.detail, /create/i, code)
      assert.equal(result.project.channelId, null)
      assert.equal(step(result, 'registered').ok, true)
      assert.deepEqual(calls.slack.map(([method]) => method), ['conversations.create'])
      assertLoads(result.project)
    }
  })

  it('leaves the project unlinked on any other channel failure, or a malformed channel id', async () => {
    const { deps } = fakeDeps({ slack: async () => { throw new Error('Slack conversations.create failed: ratelimited') } })
    const failed = await executeNewProject({ plan: PLAN, deps })
    assert.equal(step(failed, 'channel').ok, false)
    assert.match(step(failed, 'channel').detail, /link dawn-maps/)
    assert.equal(failed.project.channelId, null)
    assertLoads(failed.project)

    const odd = fakeDeps({ slack: async () => ({ ok: true, channel: { id: 'not-a-channel' } }) })
    const malformed = await executeNewProject({ plan: PLAN, deps: odd.deps })
    assert.equal(step(malformed, 'channel').ok, false)
    assert.equal(malformed.project.channelId, null)
    assertLoads(malformed.project)
  })

  it('keeps the channel when only the invite fails, and says so', async () => {
    const { deps } = fakeDeps({
      slack: async (method) => {
        if (method === 'conversations.create') return { ok: true, channel: { id: 'C0NEWPROJ1' } }
        throw new Error('Slack conversations.invite failed: not_in_channel')
      },
    })
    const result = await executeNewProject({ plan: PLAN, deps })
    assert.equal(step(result, 'channel').ok, false)
    assert.match(step(result, 'channel').detail, /not_in_channel/)
    assert.equal(result.project.channelId, 'C0NEWPROJ1')
    assertLoads(result.project)
  })

  it('reports a registration failure and hands back no project', async () => {
    const { deps, calls } = fakeDeps({
      addProject: async () => {
        throw new Error('ticket-desk: project "dawn-maps": id is already used by another project')
      },
    })
    const result = await executeNewProject({ plan: PLAN, deps })
    assert.equal(step(result, 'registered').ok, false)
    assert.match(step(result, 'registered').detail, /already used/)
    assert.equal(result.project, null)
    assert.deepEqual(calls.removed, [])
  })

  it('still registers when every middle step fails at once', async () => {
    const { deps } = fakeDeps()
    const inner = deps.run
    deps.run = async (file, args, options) => {
      if (file === 'gh') throw new Error('gh missing')
      return inner(file, args, options)
    }
    deps.linear.findTeam = async () => {
      throw new Error('down')
    }
    deps.slack = async () => {
      throw new Error('Slack conversations.create failed: missing_scope')
    }
    const result = await executeNewProject({ plan: PLAN, deps })
    assert.deepEqual(stepNames(result), ['repository', 'github', 'linear', 'channel', 'registered'])
    assert.equal(step(result, 'registered').ok, true)
    assert.deepEqual(result.project.intake, { kind: 'none' })
    assert.equal(result.project.channelId, null)
    assertLoads(result.project)
  })

  it('never throws, whatever a dependency does', async () => {
    const { deps } = fakeDeps({ slack: undefined, linear: undefined, addProject: undefined })
    const result = await executeNewProject({ plan: PLAN, deps })
    assert.deepEqual(stepNames(result), ['repository', 'github', 'linear', 'channel', 'registered'])
    assert.equal(step(result, 'registered').ok, false)
  })
})

/**
 * A real `run`, with git's global and system config swapped for ones this test controls, so
 * the outcome does not depend on how the machine running the tests is set up.
 */
function realRun({ globalConfig }) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
  env.GIT_CONFIG_GLOBAL = globalConfig
  env.GIT_CONFIG_NOSYSTEM = '1'
  const calls = []
  const run = (file, args, options = {}) => {
    calls.push([file, ...args])
    return execFileAsync(file, args, { ...options, env })
  }
  return { run, calls, env }
}

function realFs() {
  const removed = []
  const fsImpl = {
    ...fs,
    rmSync: (...args) => removed.push(['rmSync', ...args]),
    rmdirSync: (...args) => removed.push(['rmdirSync', ...args]),
    unlinkSync: (...args) => removed.push(['unlinkSync', ...args]),
  }
  return { fsImpl, removed }
}

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ticket-desk-new-project-'))
}

const quietDeps = {
  apiKey: '',
  linear: {},
  slack: async (method) => (method === 'conversations.create' ? { ok: true, channel: { id: 'C0REALDIR1' } } : { ok: true }),
  approverId: 'U0LEON123',
}

describe('new project: the repository step on a real disk', () => {
  it('makes a repository on main with a README and one commit, giving git an identity only when it has none', async () => {
    const root = tempRoot()
    const emptyConfig = path.join(root, 'empty.gitconfig')
    fs.writeFileSync(emptyConfig, '')
    const { run, calls, env } = realRun({ globalConfig: emptyConfig })
    const { fsImpl, removed } = realFs()
    const added = []
    const plan = { ...PLAN, repoDir: path.join(root, 'new', 'dawn-maps'), worktreeRoot: path.join(root, 'trees', 'dawn-maps'), github: null, linear: null }
    const result = await executeNewProject({
      plan,
      deps: { ...quietDeps, run, fsImpl, addProject: async ({ project }) => added.push(project) },
    })
    assert.equal(step(result, 'repository').ok, true, step(result, 'repository').detail)
    assert.equal(fs.readFileSync(path.join(plan.repoDir, 'README.md'), 'utf8'), '# Dawn Maps\n')
    const git = (...args) => execFileSync('git', ['-C', plan.repoDir, ...args], { env, encoding: 'utf8' }).trim()
    assert.equal(git('rev-parse', '--abbrev-ref', 'HEAD'), 'main')
    assert.equal(git('rev-list', '--count', 'main'), '1')
    assert.equal(git('log', '-1', '--format=%an <%ae>'), 'ticket-desk <ticket-desk@localhost>')
    assert.deepEqual(git('ls-files').split('\n'), ['README.md'])
    // The identity was given to that one command, not written into any config.
    assert.doesNotMatch(fs.readFileSync(path.join(plan.repoDir, '.git', 'config'), 'utf8'), /\[user\]/)
    assert.equal(fs.readFileSync(emptyConfig, 'utf8'), '')
    const commit = calls.find((call) => call.includes('commit'))
    assert.ok(commit.includes('user.name=ticket-desk'), commit.join(' '))
    assert.ok(commit.includes('user.email=ticket-desk@localhost'), commit.join(' '))
    assert.deepEqual(removed, [])
    assert.equal(added.length, 1)
    assertLoads(added[0])
    assert.equal(added[0].channelId, 'C0REALDIR1')
  })

  it('uses the configured identity and adds none of its own when git has one', async () => {
    const root = tempRoot()
    const config = path.join(root, 'person.gitconfig')
    fs.writeFileSync(config, '[user]\n\tname = Configured Person\n\temail = person@example.com\n')
    const { run, calls, env } = realRun({ globalConfig: config })
    const { fsImpl } = realFs()
    const plan = { ...PLAN, repoDir: path.join(root, 'dawn-maps'), github: null, linear: null }
    const result = await executeNewProject({ plan, deps: { ...quietDeps, run, fsImpl, addProject: async () => {} } })
    assert.equal(step(result, 'repository').ok, true, step(result, 'repository').detail)
    const author = execFileSync('git', ['-C', plan.repoDir, 'log', '-1', '--format=%an <%ae>'], { env, encoding: 'utf8' }).trim()
    assert.equal(author, 'Configured Person <person@example.com>')
    const commit = calls.find((call) => call.includes('commit'))
    assert.equal(commit.some((arg) => arg.startsWith('user.')), false, commit.join(' '))
  })

  it('clones, here from a local bare repository standing in for GitHub', async () => {
    const root = tempRoot()
    const config = path.join(root, 'person.gitconfig')
    fs.writeFileSync(config, '[user]\n\tname = Configured Person\n\temail = person@example.com\n')
    const { run, env } = realRun({ globalConfig: config })
    const source = path.join(root, 'source')
    const bare = path.join(root, 'remote.git')
    const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { env, encoding: 'utf8' }).trim()
    fs.mkdirSync(source)
    git(source, 'init', '-q', '-b', 'main')
    fs.writeFileSync(path.join(source, 'game.txt'), 'dawn maps\n')
    git(source, 'add', '.')
    git(source, 'commit', '-q', '-m', 'from upstream')
    execFileSync('git', ['clone', '-q', '--bare', source, bare], { env })

    const { fsImpl, removed } = realFs()
    const added = []
    const plan = { ...PLAN, source: 'clone', gitUrl: bare, github: null, linear: null, repoDir: path.join(root, 'clones', 'dawn-maps') }
    const result = await executeNewProject({ plan, deps: { ...quietDeps, run, fsImpl, addProject: async ({ project }) => added.push(project) } })
    assert.equal(step(result, 'repository').ok, true, step(result, 'repository').detail)
    assert.equal(fs.readFileSync(path.join(plan.repoDir, 'game.txt'), 'utf8'), 'dawn maps\n')
    assert.equal(git(plan.repoDir, 'log', '-1', '--format=%s'), 'from upstream')
    assert.equal(fs.existsSync(path.join(plan.repoDir, 'README.md')), false)
    assert.deepEqual(removed, [])
    assertLoads(added[0])
  })

  it('says when a cloned repository does not use main', async () => {
    const root = tempRoot()
    const config = path.join(root, 'person.gitconfig')
    fs.writeFileSync(config, '[user]\n\tname = Configured Person\n\temail = person@example.com\n')
    const { run, env } = realRun({ globalConfig: config })
    const source = path.join(root, 'source')
    fs.mkdirSync(source)
    const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { env, encoding: 'utf8' })
    git(source, 'init', '-q', '-b', 'trunk')
    fs.writeFileSync(path.join(source, 'a.txt'), 'a\n')
    git(source, 'add', '.')
    git(source, 'commit', '-q', '-m', 'first')
    const { fsImpl } = realFs()
    const plan = { ...PLAN, source: 'clone', gitUrl: source, github: null, linear: null, repoDir: path.join(root, 'clone') }
    const result = await executeNewProject({ plan, deps: { ...quietDeps, run, fsImpl, addProject: async () => {} } })
    assert.equal(step(result, 'repository').ok, true)
    assert.match(step(result, 'repository').detail, /trunk/)
    assert.match(step(result, 'repository').detail, /baseBranch/)
  })

  it('fails the clone cleanly when the source is not there, and leaves the disk alone', async () => {
    const root = tempRoot()
    const config = path.join(root, 'empty.gitconfig')
    fs.writeFileSync(config, '')
    const { run } = realRun({ globalConfig: config })
    const { fsImpl, removed } = realFs()
    const added = []
    const plan = { ...PLAN, source: 'clone', gitUrl: path.join(root, 'nothing-here.git'), github: null, linear: null, repoDir: path.join(root, 'clone') }
    const result = await executeNewProject({ plan, deps: { ...quietDeps, run, fsImpl, addProject: async ({ project }) => added.push(project) } })
    assert.deepEqual(stepNames(result), ['repository'])
    assert.equal(result.steps[0].ok, false)
    assert.equal(result.project, null)
    assert.deepEqual(added, [])
    assert.deepEqual(removed, [])
  })
})
