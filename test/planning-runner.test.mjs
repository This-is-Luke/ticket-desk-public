import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildClaudeArgs } from '../lib/claude-runner.mjs'
import { openStore } from '../lib/store.mjs'

const SESSION = '0b6f4c1e-8f0a-4d3e-9c57-2a1d5e7b9f10'
const PLANNING = {
  settings: { permissions: { allow: ['Read', 'Glob', 'Grep'], deny: ['Bash', 'Edit', 'Write'] } },
  rules: 'You are planning, not building.',
}
const PROJECT = {
  id: 'dawn-maps',
  name: 'Dawn Maps',
  repoDir: '/repos/dawn-maps',
  mode: 'in-place',
  profile: 'unreal',
  mcpConfig: '/config/mcp/dawn-maps.json',
  mcpAllow: ['unreal'],
}
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'desk-pending-'))

describe('a planning session is started read-only (design-control invariant 12)', () => {
  const args = buildClaudeArgs({ sessionId: SESSION, resume: false, project: PROJECT, planning: PLANNING })
  const after = (flag) => args[args.indexOf(flag) + 1]

  it('uses the planning permissions and rules, not the project’s profile', () => {
    assert.deepEqual(JSON.parse(after('--settings')), PLANNING.settings)
    assert.equal(after('--append-system-prompt'), PLANNING.rules)
  })

  it('does not accept edits on its own authority', () => {
    assert.equal(after('--permission-mode'), 'default')
  })

  it('gets no MCP servers at all, whatever the project has', () => {
    assert.equal(after('--mcp-config'), '{"mcpServers":{}}')
    assert.ok(args.includes('--strict-mcp-config'))
    assert.equal(args.join(' ').includes('dawn-maps.json'), false)
  })

  it('leaves an ordinary session exactly as it was', () => {
    const ordinary = buildClaudeArgs({ sessionId: SESSION, resume: false, project: PROJECT })
    assert.equal(ordinary[ordinary.indexOf('--permission-mode') + 1], 'acceptEdits')
    assert.equal(ordinary[ordinary.indexOf('--mcp-config') + 1], '/config/mcp/dawn-maps.json')
  })

  it('refuses planning settings with no deny list or no rules', () => {
    for (const planning of [{ rules: 'x' }, { settings: { permissions: { allow: [], deny: [] } }, rules: 'x' }, { settings: PLANNING.settings }, { settings: PLANNING.settings, rules: ' ' }]) {
      assert.throws(() => buildClaudeArgs({ sessionId: SESSION, resume: false, project: PROJECT, planning }), /planning/)
    }
  })
})

describe('what a confirm button stands for is held on this computer, once', () => {
  it('hands back what was stored, exactly once', () => {
    const store = openStore(tmp())
    const token = store.putPending({ kind: 'new-project', plan: { id: 'garden' } }, 1000)
    assert.match(token, /^[0-9a-f]{32}$/)
    assert.deepEqual(store.takePending(token, 2000), { kind: 'new-project', plan: { id: 'garden' } })
    assert.equal(store.takePending(token, 2000), null)
  })

  it('survives a restart, and expires after an hour', () => {
    const dir = tmp()
    const token = openStore(dir).putPending({ kind: 'plan' }, 1000)
    assert.deepEqual(openStore(dir).peekPending(token, 1000 + 59 * 60_000), { kind: 'plan' })
    assert.equal(openStore(dir).takePending(token, 1000 + 61 * 60_000), null)
  })

  it('answers null for anything that is not a token it issued', () => {
    const store = openStore(tmp())
    for (const value of ['', 'nope', '#meta', '__proto__', 'a'.repeat(32), null, undefined, 12]) {
      assert.equal(store.takePending(value, 1000), null)
    }
  })

  it('keeps only the newest fifty', () => {
    const store = openStore(tmp())
    const first = store.putPending({ n: 0 }, 1000)
    for (let n = 1; n <= 50; n += 1) store.putPending({ n }, 1000)
    assert.equal(store.takePending(first, 1000), null)
  })

  it('lets the desk mark a ticket it made itself as already seen by intake', () => {
    const store = openStore(tmp())
    store.setIntake('dawn-maps', { cursor: '2026-11-28T00:00:00.000Z', seen: ['a'] })
    store.markSeen('dawn-maps', 'b')
    store.markSeen('dawn-maps', 'b')
    assert.deepEqual(store.getIntake('dawn-maps'), { cursor: '2026-11-28T00:00:00.000Z', seen: ['a', 'b'] })
  })
})
