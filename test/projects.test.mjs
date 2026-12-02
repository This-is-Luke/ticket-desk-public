import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  linkProject,
  loadProjects,
  validateProjects,
} from '../lib/projects.mjs'
import {
  DEFAULT_PROFILE_NAMES,
  SECRET_ENV_KEYS,
  isAuthorised,
  isGlobalApprover,
  loadConfig,
  withoutSecrets,
} from '../lib/config.mjs'

const PROFILES = ['generic', 'node-web', 'unreal']
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ticket-desk-projects-'))

/** A project that passes every rule; each test spoils exactly one field. */
function base(overrides = {}) {
  return {
    id: 'windowshop',
    name: 'WindowShop',
    channelId: 'C0123ABCD',
    repoDir: '/abs/repo',
    mode: 'worktree',
    worktreeRoot: '/abs/trees',
    ...overrides,
  }
}

const check = (projects) => validateProjects(projects, { profileNames: PROFILES })
const one = (overrides) => check([base(overrides)])[0]

const LEGACY_ENV = {
  SLACK_CHANNEL_ID: 'C0TICKETS',
  TICKET_REPO_DIR: '/repo',
  TICKET_WORKTREE_ROOT: '/trees',
}

/** A projects file written to a fresh temp folder; returns its path. */
function projectsFile(projects) {
  const file = path.join(tmp(), 'projects.json')
  fs.writeFileSync(file, `${JSON.stringify({ projects }, null, 2)}\n`)
  return file
}

/** The env of a desk with no projects file at all: the path exists nowhere. */
function noFileEnv(extra = {}) {
  return {
    SLACK_APP_TOKEN: 'xapp-1-test',
    SLACK_BOT_TOKEN: 'xoxb-test',
    SLACK_ALLOWED_USER_IDS: 'ULEON',
    TICKET_PROJECTS_FILE: path.join(tmp(), 'absent.json'),
    ...LEGACY_ENV,
    ...extra,
  }
}

describe('projects: the registry refuses anything it cannot be sure of', () => {
  it('needs the list of profile names, so an unknown profile cannot slip through', () => {
    assert.throws(() => validateProjects([base()], {}), /profile names/)
    assert.throws(() => validateProjects([base()], { profileNames: [] }), /profile names/)
  })

  it('needs a non-empty array of projects', () => {
    assert.throws(() => check(undefined), /projects/)
    assert.throws(() => check({}), /projects/)
    assert.throws(() => check([]), /projects/)
    assert.throws(() => check(['windowshop']), /project #1/)
  })

  it('refuses a bad id and names the project', () => {
    for (const id of ['WindowShop', '1word', 'window_shop', 'a'.repeat(32), '', undefined]) {
      assert.throws(() => one({ id }), /id/, String(id))
    }
    assert.equal(one({ id: 'a' }).id, 'a')
    assert.equal(one({ id: `a${'b'.repeat(30)}` }).id, `a${'b'.repeat(30)}`)
  })

  it('refuses two projects with the same id', () => {
    assert.throws(
      () => check([base(), base({ channelId: 'C9999999' })]),
      /windowshop.*id|id.*windowshop/s
    )
  })

  it('refuses an empty name', () => {
    assert.throws(() => one({ name: '  ' }), /name/)
    assert.throws(() => one({ name: 7 }), /name/)
  })

  it('refuses a channel id of the wrong shape, and accepts null as unlinked', () => {
    for (const channelId of ['X0123ABCD', 'C123', 'c0123abcd', '', 7]) {
      assert.throws(() => one({ channelId }), /channelId/, String(channelId))
    }
    assert.equal(one({ channelId: null }).channelId, null)
    assert.equal(one({ channelId: undefined }).channelId, null)
    assert.equal(one({ channelId: 'G0123ABCD' }).channelId, 'G0123ABCD')
  })

  it('refuses two projects in the same channel, but allows many unlinked ones', () => {
    assert.throws(() => check([base(), base({ id: 'other' })]), /channelId|channel/)
    const both = check([base({ channelId: null }), base({ id: 'other', channelId: null })])
    assert.equal(both.length, 2)
  })

  it('refuses a repo path that is not absolute', () => {
    assert.throws(() => one({ repoDir: 'relative/repo' }), /repoDir/)
    assert.throws(() => one({ repoDir: '' }), /repoDir/)
  })

  it('refuses an unknown mode, a worktree without a root, and an in-place project with one', () => {
    assert.throws(() => one({ mode: 'both' }), /mode/)
    assert.throws(() => one({ mode: 'worktree', worktreeRoot: undefined }), /worktreeRoot/)
    assert.throws(() => one({ mode: 'worktree', worktreeRoot: 'trees' }), /worktreeRoot/)
    assert.throws(
      () => one({ mode: 'in-place', worktreeRoot: '/abs/trees' }),
      /worktreeRoot/
    )
    const inPlace = one({ mode: 'in-place', worktreeRoot: undefined })
    assert.equal(inPlace.mode, 'in-place')
    assert.equal(inPlace.worktreeRoot, undefined)
  })

  it('defaults the mode to worktree and the base branch to main', () => {
    const project = one({ mode: undefined })
    assert.equal(project.mode, 'worktree')
    assert.equal(project.baseBranch, 'main')
    assert.equal(one({ baseBranch: 'trunk' }).baseBranch, 'trunk')
  })

  it('refuses every malformed intake, one rule at a time', () => {
    const intake = (value) => one({ intake: value })
    assert.throws(() => intake({ kind: 'cron' }), /intake\.kind/)
    assert.throws(() => intake({}), /intake\.kind/)
    assert.throws(() => intake('webhook'), /intake/)
    assert.throws(() => intake({ kind: 'webhook' }), /teamKeys/)
    assert.throws(() => intake({ kind: 'webhook', teamKeys: [] }), /teamKeys/)
    assert.throws(() => intake({ kind: 'webhook', teamKeys: ['ws'] }), /teamKeys/)
    assert.throws(() => intake({ kind: 'webhook', teamKeys: ['WCWCWCWCWCW'] }), /teamKeys/)
    assert.throws(() => intake({ kind: 'poll', linearProject: 'Dawn Maps' }), /teamKey/)
    assert.throws(() => intake({ kind: 'poll', teamKey: 'LEO' }), /linearProject/)
    assert.throws(() => intake({ kind: 'poll', teamKey: 'LEO', linearProject: ' ' }), /linearProject/)
    assert.throws(() => intake({ kind: 'none', teamKey: 'LEO' }), /intake/)
    assert.deepEqual(intake(undefined).intake, { kind: 'none' })
    assert.deepEqual(intake({ kind: 'webhook', teamKeys: ['WS', 'W2'] }).intake, {
      kind: 'webhook',
      teamKeys: ['WS', 'W2'],
    })
  })

  it('refuses two projects claiming the same webhook team key or the same poll source', () => {
    const webhook = (id, teamKeys) =>
      base({ id, channelId: null, intake: { kind: 'webhook', teamKeys } })
    assert.throws(() => check([webhook('a', ['WS']), webhook('b', ['WS'])]), /WS/)
    assert.equal(check([webhook('a', ['WS']), webhook('b', ['DT'])]).length, 2)

    const poll = (id, linearProject) =>
      base({ id, channelId: null, intake: { kind: 'poll', teamKey: 'LEO', linearProject } })
    assert.throws(() => check([poll('a', 'Dawn Maps'), poll('b', 'Dawn Maps')]), /Dawn Maps|LEO/)
    assert.equal(check([poll('a', 'Dawn Maps'), poll('b', 'WindowShop')]).length, 2)
  })

  it('refuses an unknown profile and defaults to generic', () => {
    assert.throws(() => one({ profile: 'ue5' }), /profile/)
    assert.equal(one({ profile: undefined }).profile, 'generic')
    assert.equal(one({ profile: 'unreal' }).profile, 'unreal')
  })

  it('refuses malformed allow entries and keeps them additive', () => {
    assert.throws(() => one({ allow: 'Bash(ls)' }), /allow/)
    assert.throws(() => one({ allow: ['Bash'] }), /allow/)
    assert.throws(() => one({ allow: ['Bash()'] }), /allow/)
    assert.throws(() => one({ allow: ['Deploy(prod)'] }), /allow/)
    assert.deepEqual(one({ allow: undefined }).allow, [])
    assert.deepEqual(one({ allow: ['Bash(scripts/editor.sh:*)'] }).allow, ['Bash(scripts/editor.sh:*)'])
  })

  it('refuses mcp servers without a config file, and odd server names', () => {
    assert.throws(() => one({ mcpAllow: ['unreal'] }), /mcpConfig/)
    assert.throws(() => one({ mcpConfig: '.mcp.json', mcpAllow: ['Unreal'] }), /mcpAllow/)
    assert.throws(() => one({ mcpConfig: 7 }), /mcpConfig/)
    const project = one({ mcpConfig: '.mcp.json', mcpAllow: ['unreal'] })
    assert.equal(project.mcpConfig, '.mcp.json')
    assert.deepEqual(project.mcpAllow, ['unreal'])
    assert.equal(one({}).mcpConfig, null)
    assert.deepEqual(one({}).mcpAllow, [])
  })

  it('refuses an MCP config a session could rewrite, or one that climbs out of the repository', () => {
    // An MCP server is a child process started from that file, so the session deny list never
    // applies to it. A config inside an in-place project's own checkout would let one session
    // choose what the next one may run, so it fails closed at load.
    const inPlace = (overrides) =>
      check([{ ...base({ mode: 'in-place', worktreeRoot: undefined, ...overrides }) }])[0]
    assert.throws(() => inPlace({ mcpConfig: '.mcp.json' }), /inside the checkout/)
    assert.throws(() => inPlace({ mcpConfig: '/abs/repo/tools/.mcp.json' }), /inside the checkout/)
    assert.throws(() => one({ mcpConfig: '../../etc/evil/.mcp.json' }), /leads out of/)
    assert.equal(inPlace({ mcpConfig: '/home/you/.config/ticket-desk/dt.mcp.json' }).mcpConfig,
      '/home/you/.config/ticket-desk/dt.mcp.json')
  })

  it('refuses an approver id of the wrong shape', () => {
    assert.throws(() => one({ approvers: ['u0123456'] }), /approvers/)
    assert.throws(() => one({ approvers: 'U0123456' }), /approvers/)
    assert.throws(() => one({ approvers: ['U012'] }), /approvers/)
    assert.deepEqual(one({ approvers: ['U0123456', 'W9999999'] }).approvers, ['U0123456', 'W9999999'])
    assert.deepEqual(one({}).approvers, [])
  })

  it('refuses a non-boolean switch, and defaults the two switches safely', () => {
    assert.throws(() => one({ release: 'true' }), /release/)
    assert.throws(() => one({ notifyRequester: 1 }), /notifyRequester/)
    assert.equal(one({}).release, false)
    assert.equal(one({}).notifyRequester, true)
    assert.equal(one({ release: true }).release, true)
    assert.equal(one({ notifyRequester: false }).notifyRequester, false)
  })

  it('refuses an unknown key, so a typo cannot quietly disable a safeguard', () => {
    assert.throws(() => one({ aprovers: ['U0123456'] }), /aprovers/)
    assert.throws(() => one({ releaseing: true }), /releaseing/)
  })
})

describe('projects: loading the registry', () => {
  it('builds the single legacy project when there is no projects file', () => {
    const registry = loadProjects({
      file: path.join(tmp(), 'absent.json'),
      legacyEnv: LEGACY_ENV,
      profileNames: PROFILES,
    })
    assert.equal(registry.all.length, 1)
    const project = registry.byId('default')
    // Invariant 8: the name reaches the session's own rules ("one WindowShop ticket"), and
    // this desk never commented on a requester's Linear ticket, so it still does not.
    assert.equal(project.name, 'WindowShop')
    assert.equal(project.notifyRequester, false)
    assert.equal(project.channelId, 'C0TICKETS')
    assert.equal(project.repoDir, '/repo')
    assert.equal(project.worktreeRoot, '/trees')
    assert.equal(project.baseBranch, 'main')
    assert.equal(project.mode, 'worktree')
    assert.equal(project.profile, 'node-web')
    assert.equal(project.release, true)
    assert.deepEqual(project.intake, { kind: 'none' })
    assert.deepEqual(registry.unlinked(), [])
  })

  it('reads legacy webhook team keys and the base branch from the env', () => {
    const registry = loadProjects({
      file: path.join(tmp(), 'absent.json'),
      legacyEnv: { ...LEGACY_ENV, TICKET_TEAM_KEYS: 'WS, DT ', TICKET_BASE_BRANCH: 'trunk' },
      profileNames: PROFILES,
    })
    assert.deepEqual(registry.byId('default').intake, { kind: 'webhook', teamKeys: ['WS', 'DT'] })
    assert.equal(registry.byId('default').baseBranch, 'trunk')
  })

  it('resolves every valid identifier to the legacy project, so old cards still work', () => {
    const registry = loadProjects({
      file: path.join(tmp(), 'absent.json'),
      legacyEnv: LEGACY_ENV,
      profileNames: PROFILES,
    })
    assert.equal(registry.forIdentifier('WS-12').id, 'default')
    assert.equal(registry.forIdentifier('SLACK-3').id, 'default')
    assert.equal(registry.forIdentifier('../etc'), null)
    assert.equal(registry.forIdentifier(''), null)
  })

  it('reads and validates a projects file, and says so loudly when it cannot', () => {
    const file = projectsFile([base({ channelId: null })])
    const registry = loadProjects({ file, legacyEnv: {}, profileNames: PROFILES })
    assert.equal(registry.all.length, 1)
    assert.equal(registry.byId('windowshop').name, 'WindowShop')

    const broken = path.join(tmp(), 'projects.json')
    fs.writeFileSync(broken, '{ not json')
    assert.throws(() => loadProjects({ file: broken, legacyEnv: {}, profileNames: PROFILES }), /JSON/)

    const wrongShape = path.join(tmp(), 'projects.json')
    fs.writeFileSync(wrongShape, '{"project": []}')
    assert.throws(
      () => loadProjects({ file: wrongShape, legacyEnv: {}, profileNames: PROFILES }),
      /projects/
    )
  })

  it('reports an unreadable file instead of falling back to the legacy project', () => {
    const fsImpl = {
      readFileSync() {
        const error = new Error('permission denied')
        error.code = 'EACCES'
        throw error
      },
    }
    assert.throws(
      () => loadProjects({ file: '/abs/projects.json', legacyEnv: LEGACY_ENV, profileNames: PROFILES, fsImpl }),
      /projects.json/
    )
  })
})

describe('projects: looking a project up', () => {
  const registry = () =>
    loadProjects({
      file: projectsFile([
        base({ intake: { kind: 'webhook', teamKeys: ['WS'] }, approvers: ['U0000001'] }),
        base({
          id: 'dawn-maps',
          name: 'Dawn Maps',
          channelId: null,
          repoDir: '/abs/dawn-maps',
          mode: 'in-place',
          worktreeRoot: undefined,
          intake: { kind: 'poll', teamKey: 'DT', linearProject: 'Dawn Maps' },
        }),
      ]),
      legacyEnv: {},
      profileNames: PROFILES,
    })

  it('finds a project by id and by channel, and nothing by guesswork', () => {
    const reg = registry()
    assert.equal(reg.byId('dawn-maps').name, 'Dawn Maps')
    assert.equal(reg.byId('nope'), null)
    assert.equal(reg.byChannel('C0123ABCD').id, 'windowshop')
    assert.equal(reg.byChannel('C0OTHER'), null)
    assert.equal(reg.byChannel(undefined), null)
    assert.equal(reg.byChannel(null), null)
  })

  it('gives an unlinked project no channel at all, and lists it as unlinked', () => {
    const reg = registry()
    assert.deepEqual(
      reg.unlinked().map((project) => project.id),
      ['dawn-maps']
    )
    assert.equal(reg.byChannel(null), null)
  })

  it('resolves an identifier only through a webhook team key', () => {
    const reg = registry()
    assert.equal(reg.forIdentifier('WS-12').id, 'windowshop')
    assert.equal(reg.forIdentifier('DT-12'), null, 'poll projects are not addressed by identifier')
    assert.equal(reg.forIdentifier('XX-1'), null)
    assert.equal(reg.forIdentifier('ws-12'), null)
  })

  it('prefers a project’s own approvers and falls back to the global ones', () => {
    const reg = registry()
    const windowshop = reg.byId('windowshop')
    const dawnMaps = reg.byId('dawn-maps')
    assert.deepEqual(reg.approversOf(windowshop, ['ULEON']), ['U0000001'])
    assert.deepEqual(reg.approversOf(dawnMaps, ['ULEON']), ['ULEON'])
    assert.deepEqual(reg.approversOf(dawnMaps, []), [])
    assert.deepEqual(reg.approversOf(null, ['ULEON']), [], 'no project, no approvers')
  })
})

describe('projects: linking a channel to a project', () => {
  it('writes the channel in, leaves the other projects alone, and leaves no temp file', () => {
    const file = projectsFile([
      base({ intake: { kind: 'webhook', teamKeys: ['WS'] } }),
      base({ id: 'dawn-maps', name: 'Dawn Maps', channelId: null, repoDir: '/abs/dt' }),
    ])
    const before = JSON.parse(fs.readFileSync(file, 'utf8'))
    const { project, movedFrom } = linkProject({ file, projectId: 'dawn-maps', channelId: 'C0DAWNMAPS' })
    assert.equal(project.id, 'dawn-maps')
    assert.equal(project.channelId, 'C0DAWNMAPS')
    assert.equal(movedFrom, null)

    const after = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.deepEqual(after.projects[0], before.projects[0])
    assert.deepEqual(after.projects[1], { ...before.projects[1], channelId: 'C0DAWNMAPS' })
    assert.equal(fs.existsSync(`${file}.tmp`), false)

    const registry = loadProjects({ file, legacyEnv: {}, profileNames: PROFILES })
    assert.equal(registry.byChannel('C0DAWNMAPS').id, 'dawn-maps')
  })

  it('refuses an unknown project and a channel another project is using', () => {
    const file = projectsFile([
      base(),
      base({ id: 'dawn-maps', name: 'Dawn Maps', channelId: null, repoDir: '/abs/dt' }),
    ])
    assert.throws(() => linkProject({ file, projectId: 'nope', channelId: 'C0DAWNMAPS' }), /nope/)
    assert.throws(
      () => linkProject({ file, projectId: 'dawn-maps', channelId: 'C0123ABCD' }),
      /windowshop/
    )
    assert.throws(
      () => linkProject({ file, projectId: 'dawn-maps', channelId: 'nonsense' }),
      /channelId|channel/
    )
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).projects[1].channelId, null)
  })

  it('says why in a form the caller can answer with a fixed sentence', () => {
    // daemon.mjs answers in a channel no project owns, so the reason reaches people who are
    // not meant to be told another project's channel id or a path on the owner's computer.
    const file = projectsFile([base()])
    const reasonOf = (call) => {
      try {
        call()
      } catch (error) {
        return error.reason
      }
      return 'no error'
    }
    assert.equal(reasonOf(() => linkProject({ file, projectId: 'nope', channelId: 'C0NEW123' })), 'unknown-project')
    assert.equal(
      reasonOf(() => linkProject({ file, projectId: 'windowshop', channelId: 'nonsense' })),
      'bad-channel'
    )
    assert.equal(
      reasonOf(() => linkProject({ file: path.join(tmp(), 'absent.json'), projectId: 'x', channelId: 'C0NEW123' })),
      'unreadable'
    )
    const two = projectsFile([base(), base({ id: 'dawn-maps', name: 'Dawn Maps', channelId: null, repoDir: '/abs/dt' })])
    assert.equal(
      reasonOf(() => linkProject({ file: two, projectId: 'dawn-maps', channelId: 'C0123ABCD' })),
      'channel-taken'
    )
  })

  it('moves a project that already has a channel, and says where it came from', () => {
    // docs/design.md, linkProject: `link` only reaches the desk from an approver of the desk
    // itself, in a channel no project owns, so a mistyped channel has to be correctable from
    // Slack rather than by hand-editing projects.json.
    const file = projectsFile([base({ channelId: 'C0WRONGCH' })])
    const { project, movedFrom } = linkProject({ file, projectId: 'windowshop', channelId: 'C0RIGHTCH' })
    assert.equal(project.channelId, 'C0RIGHTCH')
    assert.equal(movedFrom, 'C0WRONGCH')
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).projects[0].channelId, 'C0RIGHTCH')

    // Linking it to the channel it already has changes nothing and is not an error.
    const again = linkProject({ file, projectId: 'windowshop', channelId: 'C0RIGHTCH' })
    assert.equal(again.movedFrom, 'C0RIGHTCH')
    assert.equal(again.project.channelId, 'C0RIGHTCH')
  })

  it('refuses to invent a projects file when there is none', () => {
    const file = path.join(tmp(), 'absent.json')
    assert.throws(() => linkProject({ file, projectId: 'dawn-maps', channelId: 'C0DAWNMAPS' }), /absent\.json/)
    assert.equal(fs.existsSync(file), false)
  })
})

describe('config: the environment everything the desk starts is given', () => {
  it('blanks every secret the env file holds, from one list', () => {
    const env = withoutSecrets({
      SLACK_APP_TOKEN: 'xapp-real',
      SLACK_BOT_TOKEN: 'xoxb-real',
      LINEAR_API_KEY: 'lin_api_real',
      TICKET_HEARTBEAT_SECRET: 'shhh',
      PATH: '/usr/bin',
    })
    for (const key of SECRET_ENV_KEYS) assert.equal(env[key], '', key)
    assert.ok(SECRET_ENV_KEYS.includes('TICKET_HEARTBEAT_SECRET'), 'the heartbeat secret is a secret')
    assert.equal(env.PATH, '/usr/bin', 'everything else is passed through')
  })

  it('turns repository git hooks off', () => {
    // `git commit` is allowed on every profile, and for a project worked on in place the
    // hooks folder is inside the folder the session edits — so a committed pre-commit hook
    // would run with the deny list never consulted.
    const env = withoutSecrets({ PATH: '/usr/bin' })
    assert.equal(env.GIT_CONFIG_COUNT, '1')
    assert.equal(env.GIT_CONFIG_KEY_0, 'core.hooksPath')
    assert.equal(env.GIT_CONFIG_VALUE_0, '/dev/null')
  })
})

describe('config: the registry, the poll interval and who may act', () => {
  it('keeps the legacy fields and adds the registry when there is no projects file', () => {
    const config = loadConfig(noFileEnv())
    assert.equal(config.channelId, 'C0TICKETS')
    assert.equal(config.repoDir, '/repo')
    assert.equal(config.worktreeRoot, '/trees')
    assert.equal(config.baseBranch, 'main')
    assert.equal(config.projects.all.length, 1)
    assert.equal(config.projects.byChannel('C0TICKETS').id, 'default')
  })

  it('drops the legacy fields when a projects file describes the desk', () => {
    const file = projectsFile([base({ release: true })])
    const config = loadConfig({
      SLACK_APP_TOKEN: 'xapp-1-test',
      SLACK_BOT_TOKEN: 'xoxb-test',
      SLACK_ALLOWED_USER_IDS: 'ULEON',
      TICKET_PROJECTS_FILE: file,
    })
    assert.equal(config.projectsFile, file)
    assert.equal(config.channelId, undefined)
    assert.equal(config.repoDir, undefined)
    assert.equal(config.worktreeRoot, undefined)
    assert.equal(config.projects.byId('windowshop').repoDir, '/abs/repo')
  })

  it('still refuses to start when a legacy desk is missing a required setting', () => {
    for (const missing of ['SLACK_CHANNEL_ID', 'TICKET_REPO_DIR', 'TICKET_WORKTREE_ROOT']) {
      assert.throws(() => loadConfig(noFileEnv({ [missing]: ' ' })), new RegExp(missing))
    }
  })

  it('polls every thirty seconds by default and never faster than ten', () => {
    assert.equal(loadConfig(noFileEnv()).pollSeconds, 30)
    assert.equal(loadConfig(noFileEnv({ TICKET_POLL_SECONDS: '60' })).pollSeconds, 60)
    assert.equal(loadConfig(noFileEnv({ TICKET_POLL_SECONDS: '2' })).pollSeconds, 10)
    assert.equal(loadConfig(noFileEnv({ TICKET_POLL_SECONDS: 'soon' })).pollSeconds, 30)
  })

  it('authorises an approver only in their own project’s channel', () => {
    const file = projectsFile([
      base({ id: 'alpha', channelId: 'C0ALPHAAA', approvers: ['UALPHAAA'] }),
      base({ id: 'beta', channelId: 'C0BETAAAA', approvers: ['UBETABBB'] }),
      base({ id: 'gamma', channelId: 'C0GAMMAAA' }),
      base({ id: 'delta', channelId: null }),
    ])
    const config = loadConfig({
      SLACK_APP_TOKEN: 'xapp-1-test',
      SLACK_BOT_TOKEN: 'xoxb-test',
      SLACK_ALLOWED_USER_IDS: 'ULEON',
      TICKET_PROJECTS_FILE: file,
    })
    assert.equal(isAuthorised(config, { userId: 'UALPHAAA', channelId: 'C0ALPHAAA' }), true)
    assert.equal(isAuthorised(config, { userId: 'UALPHAAA', channelId: 'C0BETAAAA' }), false)
    assert.equal(isAuthorised(config, { userId: 'UBETABBB', channelId: 'C0BETAAAA' }), true)
    assert.equal(isAuthorised(config, { userId: 'ULEON', channelId: 'C0ALPHAAA' }), false)
    assert.equal(isAuthorised(config, { userId: 'ULEON', channelId: 'C0GAMMAAA' }), true)
    assert.equal(isAuthorised(config, { userId: 'ULEON', channelId: 'C0UNKNOWN' }), false)
    assert.equal(isAuthorised(config, { userId: undefined, channelId: 'C0GAMMAAA' }), false)
    assert.equal(isAuthorised(config, {}), false)
    assert.equal(isAuthorised(config), false)
    assert.equal(isGlobalApprover(config, 'ULEON'), true)
    assert.equal(isGlobalApprover(config, 'UALPHAAA'), false)
    assert.equal(isGlobalApprover(config, undefined), false)
  })

  it('has the same profile names as lib/profile.mjs, which is their authority', async (t) => {
    const file = new URL('../lib/profile.mjs', import.meta.url)
    if (!fs.existsSync(file)) {
      t.skip('lib/profile.mjs is not written yet: config.mjs carries the names until it is')
      return
    }
    const { PROFILE_NAMES } = await import('../lib/profile.mjs')
    assert.deepEqual([...DEFAULT_PROFILE_NAMES].sort(), [...PROFILE_NAMES].sort())
  })
})
