import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  REQUIRED_SCOPES,
  checkClaude,
  checkDaemon,
  checkEnvFile,
  checkGit,
  checkLinearKey,
  checkNode,
  checkPlatform,
  checkProject,
  checkSlackScopes,
  checkSlackTokens,
  explainScope,
  formatCheck,
  runDoctor,
  summaryLine,
} from '../lib/doctor.mjs'

/** A fake `fetch`: one answer per Slack or Linear method, with headers where they matter. */
function fakeFetch(answers) {
  const calls = []
  const impl = async (url, options) => {
    const method = String(url).split('/').pop()
    calls.push({ method, options })
    const answer = answers[method]
    if (!answer) throw new Error(`no fake answer for ${method}`)
    if (answer.networkError) throw new Error(answer.networkError)
    return {
      ok: answer.status === undefined ? true : answer.status < 400,
      status: answer.status ?? 200,
      headers: { get: (name) => answer.headers?.[String(name).toLowerCase()] ?? null },
      json: async () => answer.body ?? {},
    }
  }
  impl.calls = calls
  return impl
}

const okRun = (answers) => async (file, args = []) => {
  const key = [file, ...args].join(' ')
  const answer = answers[key]
  if (!answer) throw new Error(`command not found: ${file}`)
  return { code: answer.code ?? 0, stdout: answer.stdout ?? '', stderr: answer.stderr ?? '' }
}

const fakeStat = (modes, files = {}) => ({
  statSync(file) {
    if (!(file in modes)) throw new Error(`ENOENT: ${file}`)
    return { mode: 0o040000 | modes[file], isDirectory: () => true }
  },
  readFileSync(file) {
    if (!(file in files)) throw new Error(`ENOENT: ${file}`)
    return files[file]
  },
})

const ALL_SCOPES = REQUIRED_SCOPES.join(',')

describe('doctor: Node', () => {
  it('passes on Node 22 and later', () => {
    const check = checkNode('v22.14.0')
    assert.equal(check.ok, true)
    assert.match(check.detail, /22\.14\.0/)
  })

  it('fails on an older Node and says what to install', () => {
    const check = checkNode('v20.11.1')
    assert.equal(check.ok, false)
    assert.match(check.detail, /20\.11\.1/)
    assert.match(check.fix, /Node 22/)
  })
})

describe('doctor: git and claude', () => {
  it('passes when git answers', async () => {
    const check = await checkGit({ run: okRun({ 'git --version': { stdout: 'git version 2.47.0' } }) })
    assert.equal(check.ok, true)
    assert.match(check.detail, /2\.47\.0/)
  })

  it('fails when git is not installed, and says how to install it', async () => {
    const check = await checkGit({ run: okRun({}) })
    assert.equal(check.ok, false)
    assert.match(check.fix, /apt install/)
  })

  it('passes when claude is installed and logged in', async () => {
    const check = await checkClaude({
      claudeBin: 'claude',
      run: okRun({
        'claude --version': { stdout: '2.1.0 (Claude Code)' },
        'claude auth status': { stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }) },
      }),
    })
    assert.equal(check.ok, true)
    assert.match(check.detail, /logged in/)
  })

  it('fails when claude is installed but nobody is logged in', async () => {
    const check = await checkClaude({
      claudeBin: 'claude',
      run: okRun({
        'claude --version': { stdout: '2.1.0' },
        'claude auth status': { stdout: JSON.stringify({ loggedIn: false }) },
      }),
    })
    assert.equal(check.ok, false)
    assert.match(check.fix, /claude auth login/)
  })

  it('fails when claude is not installed at all', async () => {
    const check = await checkClaude({ claudeBin: 'claude', run: okRun({}) })
    assert.equal(check.ok, false)
    assert.match(check.fix, /npm install -g @anthropic-ai\/claude-code|claude\.com/)
  })

  it('never prints anything from the account except whether it is logged in', async () => {
    const check = await checkClaude({
      claudeBin: 'claude',
      run: okRun({
        'claude --version': { stdout: '2.1.0' },
        'claude auth status': { stdout: JSON.stringify({ loggedIn: true, email: 'kira@example.com' }) },
      }),
    })
    assert.equal(check.detail.includes('kira@example.com'), false)
  })
})

describe('doctor: the env file', () => {
  const file = '/home/kira/.config/ticket-desk/env'

  it('passes when the file is there and only its owner can read it', () => {
    const check = checkEnvFile({ file, statImpl: fakeStat({ [file]: 0o600 }) })
    assert.equal(check.ok, true)
    assert.match(check.detail, /600/)
  })

  it('fails when anyone else can read it, and gives the exact command', () => {
    const check = checkEnvFile({ file, statImpl: fakeStat({ [file]: 0o644 }) })
    assert.equal(check.ok, false)
    assert.match(check.detail, /644/)
    assert.equal(check.fix, `chmod 600 ${file}`)
  })

  it('fails when the file is missing, and points at setup', () => {
    const check = checkEnvFile({ file, statImpl: fakeStat({}) })
    assert.equal(check.ok, false)
    assert.match(check.fix, /ticket-desk setup/)
  })
})

describe('doctor: the Slack tokens', () => {
  it('passes when both tokens are accepted', async () => {
    const check = await checkSlackTokens({
      appToken: 'xapp-1-A0-1-abcdefgh',
      botToken: 'xoxb-1-1-abcdefgh',
      fetchImpl: fakeFetch({
        'auth.test': { body: { ok: true, team: 'Dawn Maps', user: 'ticket_desk', user_id: 'U0BOT' } },
        'apps.connections.open': { body: { ok: true, url: 'wss://example.invalid' } },
      }),
    })
    assert.equal(check.ok, true)
    assert.match(check.detail, /Dawn Maps/)
  })

  it('fails on a bot token Slack refuses, naming that token', async () => {
    const check = await checkSlackTokens({
      appToken: 'xapp-1-A0-1-abcdefgh',
      botToken: 'xoxb-stale',
      fetchImpl: fakeFetch({
        'auth.test': { body: { ok: false, error: 'invalid_auth' } },
        'apps.connections.open': { body: { ok: true } },
      }),
    })
    assert.equal(check.ok, false)
    assert.match(check.detail, /SLACK_BOT_TOKEN/)
    assert.match(check.detail, /invalid_auth/)
    assert.match(check.fix, /ticket-desk setup/)
  })

  it('fails on an app token Slack refuses, naming that token', async () => {
    const check = await checkSlackTokens({
      appToken: 'xapp-stale',
      botToken: 'xoxb-1-1-abcdefgh',
      fetchImpl: fakeFetch({
        'auth.test': { body: { ok: true, team: 'Dawn Maps', user_id: 'U0BOT' } },
        'apps.connections.open': { body: { ok: false, error: 'invalid_auth' } },
      }),
    })
    assert.equal(check.ok, false)
    assert.match(check.detail, /SLACK_APP_TOKEN/)
    assert.match(check.fix, /connections:write/)
  })

  it('fails, rather than passes quietly, when Slack cannot be reached', async () => {
    const check = await checkSlackTokens({
      appToken: 'xapp-1-A0-1-abcdefgh',
      botToken: 'xoxb-1-1-abcdefgh',
      fetchImpl: fakeFetch({ 'auth.test': { networkError: 'getaddrinfo EAI_AGAIN' } }),
    })
    assert.equal(check.ok, false)
    assert.match(check.detail, /EAI_AGAIN/)
  })

  it('fails when there is no token to check', async () => {
    const check = await checkSlackTokens({ appToken: '', botToken: '', fetchImpl: fakeFetch({}) })
    assert.equal(check.ok, false)
    assert.match(check.fix, /ticket-desk setup/)
  })
})

describe('doctor: the Slack scopes', () => {
  it('passes when every scope the desk needs is on the token', async () => {
    const check = await checkSlackScopes({
      botToken: 'xoxb-1-1-abcdefgh',
      fetchImpl: fakeFetch({ 'auth.test': { body: { ok: true }, headers: { 'x-oauth-scopes': ALL_SCOPES } } }),
    })
    assert.equal(check.ok, true)
    assert.match(check.detail, /7 of 7|all 7/)
  })

  it('names each missing scope and what stops working without it', async () => {
    const present = REQUIRED_SCOPES.filter((scope) => !['files:read', 'files:write', 'channels:read'].includes(scope))
    const check = await checkSlackScopes({
      botToken: 'xoxb-1-1-abcdefgh',
      fetchImpl: fakeFetch({ 'auth.test': { body: { ok: true }, headers: { 'x-oauth-scopes': present.join(',') } } }),
    })
    assert.equal(check.ok, false)
    assert.match(check.detail, /files:read: files you upload are not passed on/)
    assert.match(check.detail, /files:write: ticket files and the closing record are not posted/)
    assert.match(check.detail, /channels:read: setup cannot offer you a list of channels/)
    assert.equal(check.detail.includes('chat:write:'), false, 'a scope that is present must not be listed')
    assert.match(check.fix, /OAuth & Permissions/)
    assert.match(check.fix, /reinstall/i)
  })

  it('explains every scope it asks for, so no missing scope is reported without a reason', () => {
    for (const scope of REQUIRED_SCOPES) {
      assert.match(explainScope(scope), /\S/, scope)
    }
    assert.match(explainScope('channels:read'), /setup cannot offer you a list of channels/)
    assert.match(explainScope('groups:read'), /list of private channels/)
    assert.match(explainScope('made:up'), /not one this desk asks for/)
  })

  it('fails when Slack sends no scope header at all, instead of assuming the best', async () => {
    const check = await checkSlackScopes({
      botToken: 'xoxb-1-1-abcdefgh',
      fetchImpl: fakeFetch({ 'auth.test': { body: { ok: true }, headers: {} } }),
    })
    assert.equal(check.ok, false)
    assert.match(check.detail, /no scopes/i)
  })
})

describe('doctor: the Linear key', () => {
  const viewer = { 'graphql': { body: { data: { viewer: { name: 'Kira', email: 'kira@example.com' } } } } }

  it('passes when Linear accepts the key', async () => {
    const check = await checkLinearKey({ apiKey: 'lin_api_abcdefgh', needed: true, fetchImpl: fakeFetch(viewer) })
    assert.equal(check.ok, true)
    assert.match(check.detail, /Kira/)
  })

  it('fails when Linear refuses the key', async () => {
    const check = await checkLinearKey({
      apiKey: 'lin_api_stale',
      needed: true,
      fetchImpl: fakeFetch({ graphql: { status: 401, body: { errors: [{ message: 'Authentication required' }] } } }),
    })
    assert.equal(check.ok, false)
    assert.match(check.detail, /Authentication required/)
    assert.match(check.fix, /Personal API keys/)
  })

  it('fails when a project reads Linear but no key is set', async () => {
    const check = await checkLinearKey({ apiKey: '', needed: true, fetchImpl: fakeFetch({}) })
    assert.equal(check.ok, false)
    assert.match(check.fix, /LINEAR_API_KEY/)
  })

  it('passes, with a note, when no project reads Linear', async () => {
    const check = await checkLinearKey({ apiKey: '', needed: false, fetchImpl: fakeFetch({}) })
    assert.equal(check.ok, true)
    assert.match(check.detail, /no project/)
  })
})

describe('doctor: the platform', () => {
  it('passes on each platform the desk runs on', () => {
    for (const platform of ['linux', 'wsl', 'darwin']) {
      const check = checkPlatform({ detectPlatform: () => platform })
      assert.equal(check.ok, true, platform)
      assert.match(check.detail, new RegExp(platform === 'wsl' ? 'Windows' : platform, 'i'))
    }
  })

  it('fails on anything else and says what is supported', () => {
    const check = checkPlatform({ detectPlatform: () => 'unsupported' })
    assert.equal(check.ok, false)
    assert.match(check.fix, /WSL|Linux|macOS/)
  })
})

describe('doctor: one project', () => {
  const project = {
    id: 'dawn-maps',
    name: 'Dawn Maps',
    channelId: 'C0123ABCD',
    repoDir: '/home/kira/dev/dawn-maps',
    mode: 'in-place',
    intake: { kind: 'poll', teamKey: 'DT', linearProject: 'Dawn Maps' },
    profile: 'generic',
  }
  const deps = (over = {}) => ({
    botToken: 'xoxb-1-1-abcdefgh',
    statImpl: fakeStat({ '/home/kira/dev/dawn-maps': 0o755, '/home/kira/dev/dawn-maps/.git': 0o755 }),
    fetchImpl: fakeFetch({
      'conversations.info': { body: { ok: true, channel: { name: 'dawn-maps', is_member: true } } },
    }),
    buildSessionSettings: () => ({ permissions: { allow: [], deny: [] }, rejected: [] }),
    ...over,
  })
  const byName = (checks, part) => checks.find((check) => check.name.includes(part))

  it('passes a project whose folder, channel and permissions are all in order', async () => {
    const checks = await checkProject(project, deps())
    assert.ok(checks.length >= 3)
    for (const check of checks) assert.equal(check.ok, true, `${check.name}: ${check.detail}`)
    assert.ok(checks.every((check) => check.name.includes('dawn-maps')))
  })

  it('fails when the folder is not there', async () => {
    const checks = await checkProject(project, deps({ statImpl: fakeStat({}) }))
    const check = byName(checks, 'repository')
    assert.equal(check.ok, false)
    assert.match(check.detail, /\/home\/kira\/dev\/dawn-maps/)
    assert.match(check.fix, /git clone|projects\.json/)
  })

  it('fails when the folder is there but is not a git checkout', async () => {
    const checks = await checkProject(project, deps({ statImpl: fakeStat({ '/home/kira/dev/dawn-maps': 0o755 }) }))
    const check = byName(checks, 'repository')
    assert.equal(check.ok, false)
    assert.match(check.fix, /git init|git clone/)
  })

  it('fails when the project has no channel yet, and says how to link it', async () => {
    const checks = await checkProject({ ...project, channelId: null }, deps())
    const check = byName(checks, 'channel')
    assert.equal(check.ok, false)
    assert.match(check.fix, /link dawn-maps/)
  })

  it('does not call a channel wrong when the app simply lacks the permission to look', async () => {
    const checks = await checkProject(
      project,
      deps({ fetchImpl: fakeFetch({ 'conversations.info': { body: { ok: false, error: 'missing_scope' } } }) })
    )
    const check = byName(checks, 'channel')
    assert.equal(check.ok, true)
    assert.match(check.detail, /not checked/)
    assert.match(check.detail, /channels:read/)
  })

  it('fails when the desk is not a member of the channel, and gives the invite', async () => {
    const checks = await checkProject(
      project,
      deps({
        fetchImpl: fakeFetch({
          'conversations.info': { body: { ok: true, channel: { name: 'dawn-maps', is_member: false } } },
        }),
      })
    )
    const check = byName(checks, 'channel')
    assert.equal(check.ok, false)
    assert.match(check.fix, /\/invite/)
  })

  it('fails when the channel cannot be read at all', async () => {
    const checks = await checkProject(
      project,
      deps({ fetchImpl: fakeFetch({ 'conversations.info': { body: { ok: false, error: 'channel_not_found' } } }) })
    )
    const check = byName(checks, 'channel')
    assert.equal(check.ok, false)
    assert.match(check.detail, /channel_not_found/)
  })

  it('fails when an extra permission was dropped for clashing with the deny list', async () => {
    const checks = await checkProject(
      { ...project, allow: ['Bash(git push:*)'] },
      deps({
        buildSessionSettings: () => ({
          permissions: { allow: [], deny: ['Bash(git push:*)'] },
          rejected: ['Bash(git push:*)'],
        }),
      })
    )
    const check = byName(checks, 'permissions')
    assert.equal(check.ok, false)
    assert.match(check.detail, /Bash\(git push:\*\)/)
    assert.match(check.fix, /projects\.json/)
  })

  it('checks the MCP config file only when the project names one', async () => {
    assert.equal(byName(await checkProject(project, deps()), 'MCP'), undefined)
    const withMcp = { ...project, mcpConfig: '.mcp.json', mcpAllow: ['unreal'] }
    const missing = byName(await checkProject(withMcp, deps()), 'MCP')
    assert.equal(missing.ok, false)
    assert.match(missing.detail, /\/home\/kira\/dev\/dawn-maps\/\.mcp\.json/)
    const present = byName(
      await checkProject(withMcp, {
        ...deps(),
        statImpl: fakeStat({
          '/home/kira/dev/dawn-maps': 0o755,
          '/home/kira/dev/dawn-maps/.git': 0o755,
          '/home/kira/dev/dawn-maps/.mcp.json': 0o644,
        }),
      }),
      'MCP'
    )
    assert.equal(present.ok, true)
  })
})

describe('doctor: whether the desk is actually running', () => {
  const marker = (body) => fakeStat({}, { '/state/daemon.json': body })

  it('passes when the marker names a live process', () => {
    const check = checkDaemon({
      stateDir: '/state',
      readFileImpl: marker(JSON.stringify({ pid: 999, startedAt: '2026-11-28T09:00:00.000Z' })),
      isAlive: (pid) => pid === 999,
    })
    assert.equal(check.ok, true)
    assert.match(check.detail, /999/)
    assert.match(check.detail, /2026-11-28 09:00/)
  })

  it('fails, with the command that starts it, when there is no marker at all', () => {
    // README.md and both guides send people here first when something seems wrong, so a desk
    // that is not running must not read as a clean bill of health.
    const check = checkDaemon({
      stateDir: '/state',
      readFileImpl: fakeStat({}, {}),
      startCommand: 'systemctl --user start ticket-desk',
    })
    assert.equal(check.ok, false)
    assert.match(check.detail, /not running/)
    assert.equal(check.fix, 'systemctl --user start ticket-desk')
  })

  it('fails when the marker names a process that is gone, or names none', () => {
    const dead = checkDaemon({
      stateDir: '/state',
      readFileImpl: marker(JSON.stringify({ pid: 999 })),
      isAlive: () => false,
      startCommand: 'node bin/ticket-desk.mjs run',
    })
    assert.equal(dead.ok, false)
    assert.match(dead.detail, /stopped without saying so/)

    for (const body of ['{}', '{"pid":"nonsense"}', 'not json']) {
      assert.equal(checkDaemon({ stateDir: '/state', readFileImpl: marker(body) }).ok, false, body)
    }
  })
})

describe('doctor: the branch a project starts its sessions from', () => {
  const project = {
    id: 'dawn-maps',
    name: 'Dawn Maps',
    channelId: null,
    repoDir: '/repo',
    mode: 'worktree',
    worktreeRoot: '/trees',
    baseBranch: 'main',
  }
  const stat = fakeStat({ '/repo': 0o755, '/repo/.git': 0o755 })

  it('passes when the branch is there', async () => {
    const checks = await checkProject(project, {
      statImpl: stat,
      fetchImpl: fakeFetch({}),
      run: okRun({ 'git -C /repo rev-parse --verify refs/heads/main': { stdout: 'abc' } }),
    })
    const base = checks.find((check) => check.name.includes('base branch'))
    assert.equal(base.ok, true)
    assert.equal(base.detail, 'main')
  })

  it('fails naming the branches there are, rather than letting git fail inside Slack', async () => {
    const checks = await checkProject(
      { ...project, baseBranch: 'main' },
      {
        statImpl: stat,
        fetchImpl: fakeFetch({}),
        run: okRun({
          'git -C /repo rev-parse --verify refs/heads/main': { code: 1, stderr: 'not a ref' },
          'git -C /repo branch --format=%(refname:short)': { stdout: 'master\ndevelop\n' },
        }),
      }
    )
    const base = checks.find((check) => check.name.includes('base branch'))
    assert.equal(base.ok, false)
    assert.match(base.detail, /no branch "main"/)
    assert.match(base.fix, /baseBranch for dawn-maps/)
    assert.match(base.fix, /master, develop/)
  })

  it('asks nothing of an in-place project, which starts no branch', async () => {
    const checks = await checkProject(
      { ...project, mode: 'in-place', worktreeRoot: undefined },
      { statImpl: stat, fetchImpl: fakeFetch({}), run: okRun({}) }
    )
    assert.equal(checks.some((check) => check.name.includes('base branch')), false)
  })
})

describe('doctor: the whole run', () => {
  const healthy = () => ({
    config: {
      envFile: '/home/kira/.config/ticket-desk/env',
      appToken: 'xapp-1-A0-1-abcdefgh',
      botToken: 'xoxb-1-1-abcdefgh',
      linearApiKey: 'lin_api_abcdefgh',
      claudeBin: 'claude',
      stateDir: '/home/kira/.local/state/ticket-desk',
      projects: [
        {
          id: 'dawn-maps',
          name: 'Dawn Maps',
          channelId: 'C0123ABCD',
          repoDir: '/home/kira/dev/dawn-maps',
          mode: 'in-place',
          intake: { kind: 'poll', teamKey: 'DT', linearProject: 'Dawn Maps' },
          profile: 'generic',
        },
      ],
    },
    nodeVersion: 'v22.14.0',
    run: okRun({
      'git --version': { stdout: 'git version 2.47.0' },
      'claude --version': { stdout: '2.1.0' },
      'claude auth status': { stdout: JSON.stringify({ loggedIn: true }) },
    }),
    statImpl: fakeStat(
      {
        '/home/kira/.config/ticket-desk/env': 0o600,
        '/home/kira/dev/dawn-maps': 0o755,
        '/home/kira/dev/dawn-maps/.git': 0o755,
      },
      {
        '/home/kira/.local/state/ticket-desk/daemon.json': JSON.stringify({
          pid: 4321,
          startedAt: '2026-11-28T09:00:00.000Z',
        }),
      }
    ),
    isAlive: () => true,
    fetchImpl: fakeFetch({
      'auth.test': { body: { ok: true, team: 'Dawn Maps', user_id: 'U0BOT' }, headers: { 'x-oauth-scopes': ALL_SCOPES } },
      'apps.connections.open': { body: { ok: true } },
      graphql: { body: { data: { viewer: { name: 'Kira' } } } },
      'conversations.info': { body: { ok: true, channel: { name: 'dawn-maps', is_member: true } } },
    }),
    detectPlatform: () => 'linux',
    buildSessionSettings: () => ({ permissions: { allow: [], deny: [] }, rejected: [] }),
  })

  it('reports every check, and is happy when they all pass', async () => {
    const lines = []
    const result = await runDoctor({ ...healthy(), print: (line) => lines.push(line) })
    assert.equal(result.ok, true)
    assert.ok(result.checks.length >= 9, String(result.checks.length))
    assert.equal(result.failed.length, 0)
    assert.equal(lines.length > 0, true)
    assert.equal(lines.join('\n').includes('xoxb-'), false, 'doctor must never print a token')
  })

  it('is unhappy when any single check fails, and says how many', async () => {
    const deps = healthy()
    deps.statImpl = fakeStat(
      {
        '/home/kira/.config/ticket-desk/env': 0o644,
        '/home/kira/dev/dawn-maps': 0o755,
        '/home/kira/dev/dawn-maps/.git': 0o755,
      },
      {
        '/home/kira/.local/state/ticket-desk/daemon.json': JSON.stringify({ pid: 4321 }),
      }
    )
    const lines = []
    const result = await runDoctor({ ...deps, print: (line) => lines.push(line) })
    assert.equal(result.ok, false)
    assert.equal(result.failed.length, 1)
    assert.match(lines.join('\n'), /chmod 600/)
  })

  it('still reports the other checks when one of them throws', async () => {
    const deps = healthy()
    deps.detectPlatform = () => {
      throw new Error('cannot read /proc/version')
    }
    const result = await runDoctor({ ...deps, print: () => {} })
    assert.equal(result.ok, false)
    assert.ok(result.checks.length >= 9)
    assert.match(result.failed[0].detail, /cannot read \/proc\/version/)
  })
})

describe('doctor: how a line reads', () => {
  it('marks a pass with no fix line', () => {
    const text = formatCheck({ name: 'Node', ok: true, detail: 'v22.14.0' })
    // "ok" and "FAIL" are padded to the same width, so the names line up down the page
    assert.match(text, /^ok {3}Node: v22\.14\.0$/)
  })

  it('does not call a run with a warning in it a clean run', () => {
    // The `warn` verdict exists for the one line the owner must not skim past: a project whose
    // sessions hold credentials that can change a live system. A last line reading "All 43
    // checks passed" is exactly the permission to skim past it.
    const checks = [
      { name: 'Node', ok: true, detail: 'v22.14.0' },
      { name: 'project acme cloud access', ok: true, warn: true, detail: 'sessions hold admin credentials' },
    ]
    assert.equal(summaryLine([checks[0]]), 'All 1 checks passed.')
    assert.equal(summaryLine(checks), 'All 2 checks passed, 1 with a warning above.')
    assert.equal(summaryLine([...checks, { name: 'env file', ok: false, detail: 'mode is 644' }]),
      '1 of 3 checks failed. Each one above says how to fix it.')
  })

  it('marks a failure and puts the fix on its own line', () => {
    const text = formatCheck({ name: 'env file', ok: false, detail: 'mode is 644', fix: 'chmod 600 /x/env' })
    const [first, second] = text.split('\n')
    assert.match(first, /^FAIL env file: mode is 644$/)
    assert.match(second, /^ {6}fix: chmod 600 \/x\/env$/)
  })
})
