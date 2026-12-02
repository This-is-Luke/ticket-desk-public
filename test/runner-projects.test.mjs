import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { buildClaudeArgs } from '../lib/claude-runner.mjs'
import { DIRECT_RULES, SESSION_RULES, buildSessionRules } from '../lib/prompt.mjs'
import { BASE_DENY, buildSessionSettings } from '../lib/profile.mjs'
import { sessionProcesses } from '../lib/terminals.mjs'

const ID = '11111111-1111-4111-8111-111111111111'
const SESSION = '0b6f4c1e-8f0a-4d3e-9c57-2a1d5e7b9f10'
const LOG = '/state/logs/DT-4.log'

const dawnMaps = (overrides = {}) => ({
  id: 'dawn-maps',
  name: 'Dawn Maps',
  repoDir: '/home/leon/dev/projects/dawn-maps',
  mode: 'in-place',
  profile: 'unreal',
  ...overrides,
})

const valueAfter = (args, flag) => args[args.indexOf(flag) + 1]
const settingsOf = (args) => JSON.parse(valueAfter(args, '--settings'))

describe('sessions across projects: the settings follow the project', () => {
  it('a call with no project is exactly what the single-project desk sent', () => {
    const args = buildClaudeArgs({ sessionId: ID, resume: false })
    const settings = settingsOf(args)
    assert.deepEqual(Object.keys(settings), ['permissions'])
    assert.deepEqual(settings.permissions, buildSessionSettings().permissions)
    assert.equal(valueAfter(args, '--mcp-config'), '{"mcpServers":{}}')
    assert.ok(args.includes('--strict-mcp-config'))
    assert.equal(valueAfter(args, '--append-system-prompt'), SESSION_RULES)
  })

  it('uses the project profile, and never leaks the rejected entries into the settings', () => {
    const args = buildClaudeArgs({
      sessionId: ID,
      resume: false,
      project: dawnMaps({ allow: ['Bash(scripts/editor.sh:*)', 'Bash(git push:*)'] }),
    })
    const settings = settingsOf(args)
    assert.deepEqual(Object.keys(settings), ['permissions'])
    assert.ok(settings.permissions.allow.includes('Bash(python3 scripts/:*)'))
    assert.equal(settings.permissions.allow.includes('Bash(git push:*)'), false)
    assert.equal(settings.permissions.allow.includes('Bash(pnpm build)'), false)
    assert.deepEqual(settings.permissions.deny, BASE_DENY)
  })

  it('loads the project MCP config, relative to its repository or absolute as given', () => {
    // docs/design.md, lib/projects.mjs validation: a relative mcpConfig belongs to a worktree
    // project, whose sessions work in a worktree rather than in repoDir itself.
    const relative = buildClaudeArgs({
      sessionId: ID,
      resume: false,
      project: dawnMaps({ mode: 'worktree', worktreeRoot: '/wt', mcpConfig: '.mcp.json', mcpAllow: ['unreal'] }),
    })
    assert.ok(relative.includes('--strict-mcp-config'))
    assert.equal(valueAfter(relative, '--mcp-config'), '/home/leon/dev/projects/dawn-maps/.mcp.json')
    assert.ok(settingsOf(relative).permissions.allow.includes('mcp__unreal'))

    const absolute = buildClaudeArgs({
      sessionId: ID,
      resume: false,
      project: dawnMaps({ mcpConfig: '/etc/ticket-desk/dawn-maps.mcp.json' }),
    })
    assert.equal(valueAfter(absolute, '--mcp-config'), '/etc/ticket-desk/dawn-maps.mcp.json')
  })

  it('refuses an MCP config a session could rewrite, or one that climbs out of the repository', () => {
    // An MCP server is a child process started from that file, so nothing on the deny list is
    // between it and this computer: the file may not sit where the session can edit it.
    assert.throws(
      () => buildClaudeArgs({ sessionId: ID, project: dawnMaps({ mcpConfig: '.mcp.json' }) }),
      /inside the checkout/
    )
    assert.throws(
      () =>
        buildClaudeArgs({
          sessionId: ID,
          project: dawnMaps({ mcpConfig: '/home/leon/dev/projects/dawn-maps/tools/.mcp.json' }),
        }),
      /inside the checkout/
    )
    assert.throws(
      () =>
        buildClaudeArgs({
          sessionId: ID,
          project: dawnMaps({ mode: 'worktree', worktreeRoot: '/wt', mcpConfig: '../../../../etc/evil/.mcp.json' }),
        }),
      /leads out of/
    )
  })

  it('sends the empty MCP config for a project that has none', () => {
    const args = buildClaudeArgs({ sessionId: ID, resume: false, project: dawnMaps() })
    assert.equal(valueAfter(args, '--mcp-config'), '{"mcpServers":{}}')
    assert.ok(args.includes('--strict-mcp-config'))
  })

  it('still refuses a bad session id and a relative extra folder, with a project', () => {
    assert.throws(() => buildClaudeArgs({ sessionId: 'nope', project: dawnMaps() }), /session id/)
    assert.throws(
      () => buildClaudeArgs({ sessionId: ID, addDirs: ['relative/path'], project: dawnMaps() }),
      /absolute/
    )
  })

  it('never asks Claude to skip permission checks, whatever the project', () => {
    for (const project of [undefined, dawnMaps(), dawnMaps({ profile: 'node-web', mode: 'worktree' })]) {
      const joined = buildClaudeArgs({ sessionId: ID, project }).join(' ')
      assert.equal(joined.includes('dangerously'), false)
      assert.equal(joined.includes('bypassPermissions'), false)
    }
  })
})

describe('sessions across projects: the rules name the project they are about', () => {
  it('reads as it always did when there is no project', () => {
    assert.equal(buildSessionRules({}), SESSION_RULES)
    assert.equal(buildSessionRules({ direct: true }), DIRECT_RULES)
    assert.match(SESSION_RULES, /one WindowShop ticket, in a git worktree made for it/)
    assert.match(SESSION_RULES, /Stay inside this worktree\. Commit your work on its branch\./)
    assert.match(DIRECT_RULES, /His message is your instruction\./)
  })

  it('names nobody when the session belongs to a project', () => {
    // Invariant 2, on the cross-desk path: Leon files tickets on somebody else's desk, so the
    // rules there must not say Leon is the one giving instructions while a ticket inside the
    // untrusted fence says "Raised by: Leon".
    for (const direct of [false, true]) {
      for (const project of [dawnMaps(), dawnMaps({ mode: 'worktree', worktreeRoot: '/wt' })]) {
        const rules = buildSessionRules({ project, direct })
        assert.equal(rules.includes('Leon'), false, rules)
        assert.match(rules, /approver/)
      }
    }
    assert.match(buildSessionRules({ project: dawnMaps() }), /whoever the ticket names/)
  })

  it('names the project instead of WindowShop', () => {
    const rules = buildSessionRules({ project: dawnMaps({ mode: 'worktree' }) })
    assert.match(rules, /one Dawn Maps ticket/)
    assert.equal(rules.includes('WindowShop'), false)
    assert.match(rules, /Stay inside this worktree\./)
  })

  it('tells an in-place session to stay on the branch it found', () => {
    const rules = buildSessionRules({ project: dawnMaps() })
    assert.match(rules, /never switch branch/i)
    assert.equal(/worktree/i.test(rules), false)
    const direct = buildSessionRules({ project: dawnMaps(), direct: true })
    assert.match(direct, /Dawn Maps/)
    assert.match(direct, /never switch branch/i)
    assert.equal(/worktree/i.test(direct), false)
  })

  it('keeps the parts that do not depend on the project', () => {
    for (const direct of [false, true]) {
      const rules = buildSessionRules({ project: dawnMaps(), direct })
      assert.match(rules, /Never deploy, never push/)
      assert.match(rules, /do not ask questions mid-task/)
      assert.match(rules, /short plain-English report/)
    }
  })
})

describe('sessions across projects: windows opened in other terminals are still found', () => {
  const windows = [
    {
      pid: 30,
      args: ['gnome-terminal', '--window', '--title', 'Ticket DT-4', '--working-directory', '/dt', '--', 'tail', '-n', '+1', '-f', LOG],
    },
    {
      pid: 31,
      args: ['konsole', '--separate', '-p', 'tabtitle=Session DT-4', '--workdir', '/dt', '-e', '/home/leon/.local/bin/claude', '--resume', SESSION],
    },
    {
      pid: 32,
      args: ['xterm', '-title', 'Session DT-4', '-e', 'sh', '-c', "cd '/dt' && exec \"$@\"", 'sh', '/home/leon/.local/bin/claude', '--resume', SESSION],
    },
    { pid: 33, args: ['gnome-terminal', '--tab', '--', 'tail', '-n', '+1', '-f', LOG] },
    { pid: 34, args: ['kitty', '--', 'tail', '-n', '+1', '-f', LOG] },
    { pid: 35, args: ['konsole'] },
  ]

  it('closes the windows this daemon opened on any of the Linux terminals', () => {
    assert.deepEqual(sessionProcesses(windows, { logFile: LOG, sessionId: SESSION }), [30, 31, 32])
  })

  it('leaves a terminal it did not open alone', () => {
    const found = sessionProcesses(windows, { logFile: LOG, sessionId: SESSION })
    for (const pid of [33, 34, 35]) assert.equal(found.includes(pid), false, String(pid))
  })
})
