import { describe, it, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { HOOK_EVENTS, checkHook, runHook } from '../lib/hooks.mjs'

// Ownership and permission bits are a POSIX idea; Windows has neither in this form.
const posix = process.platform !== 'win32' && typeof process.getuid === 'function'
const uid = posix ? process.getuid() : -1

function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  fs.chmodSync(dir, 0o700)
  return dir
}

function writeHook(dir, name, body, mode = 0o700) {
  const file = path.join(dir, name)
  fs.writeFileSync(file, body)
  fs.chmodSync(file, mode)
  return file
}

/** The real fs, with every call counted, so a refusal can be shown to touch nothing. */
function countingFs() {
  const calls = []
  const proxy = new Proxy(fs, {
    get(target, key) {
      const value = target[key]
      if (typeof value !== 'function') return value
      return (...args) => {
        calls.push(String(key))
        return value.apply(target, args)
      }
    },
  })
  return { fsImpl: proxy, calls }
}

describe('hooks: the event list', () => {
  it('is exactly the named events', () => {
    // `qa-failed` joined the list with the `failed` thread command: a task QA sent back is a
    // moment the owner's own records want, and it is not a close.
    assert.deepEqual(HOOK_EVENTS, ['project-created', 'tickets-created', 'session-started', 'session-closed', 'qa-failed'])
  })
})

describe('hooks: checkHook', { skip: !posix }, () => {
  let dir
  beforeEach(() => {
    dir = tempDir('ticket-desk-hooks-')
  })

  it('accepts an owner-only executable regular file for every named event', () => {
    for (const event of HOOK_EVENTS) {
      writeHook(dir, event, '#!/bin/sh\nexit 0\n')
      const result = checkHook({ dir, event, uid })
      assert.equal(result.runnable, true, `${event}: ${result.reason}`)
      assert.equal(result.file, path.join(dir, event))
    }
  })

  it('accepts a file others may read and run but not write', () => {
    writeHook(dir, 'session-closed', '#!/bin/sh\nexit 0\n', 0o755)
    assert.equal(checkHook({ dir, event: 'session-closed', uid }).runnable, true)
  })

  it('refuses a missing file', () => {
    const result = checkHook({ dir, event: 'session-closed', uid })
    assert.equal(result.runnable, false)
    assert.match(result.reason, /no hook/i)
  })

  it('refuses a directory where the file should be', () => {
    fs.mkdirSync(path.join(dir, 'session-closed'), { mode: 0o700 })
    const result = checkHook({ dir, event: 'session-closed', uid })
    assert.equal(result.runnable, false)
    assert.match(result.reason, /regular file/)
  })

  it('refuses a symlink, even to a good hook', () => {
    const elsewhere = tempDir('ticket-desk-hook-target-')
    const target = writeHook(elsewhere, 'real', '#!/bin/sh\nexit 0\n')
    fs.symlinkSync(target, path.join(dir, 'session-closed'))
    const result = checkHook({ dir, event: 'session-closed', uid })
    assert.equal(result.runnable, false)
    assert.match(result.reason, /symlink/)
  })

  it('refuses a file its owner cannot execute', () => {
    writeHook(dir, 'session-closed', '#!/bin/sh\nexit 0\n', 0o600)
    const result = checkHook({ dir, event: 'session-closed', uid })
    assert.equal(result.runnable, false)
    assert.match(result.reason, /executable/)
  })

  it('refuses a file the group or anyone may write', () => {
    for (const mode of [0o770, 0o720, 0o702, 0o777]) {
      writeHook(dir, 'session-closed', '#!/bin/sh\nexit 0\n', mode)
      const result = checkHook({ dir, event: 'session-closed', uid })
      assert.equal(result.runnable, false, mode.toString(8))
      assert.match(result.reason, /writable/)
    }
  })

  it('refuses when the hooks folder itself is writable by the group or anyone', () => {
    writeHook(dir, 'session-closed', '#!/bin/sh\nexit 0\n')
    for (const mode of [0o770, 0o707]) {
      fs.chmodSync(dir, mode)
      const result = checkHook({ dir, event: 'session-closed', uid })
      assert.equal(result.runnable, false, mode.toString(8))
      assert.match(result.reason, /folder/)
      assert.match(result.reason, /writable/)
    }
  })

  it('refuses a file owned by someone else', () => {
    writeHook(dir, 'session-closed', '#!/bin/sh\nexit 0\n')
    const result = checkHook({ dir, event: 'session-closed', uid: uid + 1 })
    assert.equal(result.runnable, false)
    assert.match(result.reason, /owned/)
  })

  it('refuses without a uid to compare against', () => {
    writeHook(dir, 'session-closed', '#!/bin/sh\nexit 0\n')
    const result = checkHook({ dir, event: 'session-closed', uid: undefined })
    assert.equal(result.runnable, false)
  })

  it('refuses a relative or missing folder without touching the disk', () => {
    for (const bad of ['hooks', './hooks', '', undefined, null, 42]) {
      const { fsImpl, calls } = countingFs()
      const result = checkHook({ dir: bad, event: 'session-closed', fsImpl, uid })
      assert.equal(result.runnable, false, String(bad))
      assert.match(result.reason, /absolute/)
      assert.deepEqual(calls, [])
    }
  })

  it('refuses an unknown event name, including ones that climb out, without touching the disk', () => {
    writeHook(dir, 'x', '#!/bin/sh\nexit 0\n')
    for (const event of ['nope', '../x', 'session-closed/../../x', 'session-closed/', 'Session-Closed', '', undefined, null]) {
      const { fsImpl, calls } = countingFs()
      const result = checkHook({ dir, event, fsImpl, uid })
      assert.equal(result.runnable, false, String(event))
      assert.equal(result.file, null)
      assert.match(result.reason, /event/)
      assert.deepEqual(calls, [])
    }
  })

  it('never throws, even when the file system does', () => {
    const fsImpl = {
      lstatSync() {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' })
      },
      statSync() {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' })
      },
    }
    const result = checkHook({ dir, event: 'session-closed', fsImpl, uid })
    assert.equal(result.runnable, false)
    assert.match(result.reason, /EACCES/)
  })
})

describe('hooks: runHook', { skip: !posix }, () => {
  let dir
  let out
  beforeEach(() => {
    dir = tempDir('ticket-desk-hooks-')
    out = tempDir('ticket-desk-hook-out-')
  })

  it('hands the payload over as JSON on stdin and runs in the hooks folder', async () => {
    writeHook(dir, 'project-created', '#!/bin/sh\n/bin/cat > "$OUT/stdin.json"\npwd > "$OUT/cwd.txt"\n')
    const payload = { projectId: 'dawn-maps', name: 'Dawn Maps', nested: { list: [1, 2, 3] } }
    const result = await runHook({ dir, event: 'project-created', payload, env: { OUT: out }, uid })
    assert.deepEqual(result, { ran: true, ok: true, detail: '' })
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(out, 'stdin.json'), 'utf8')), payload)
    assert.equal(fs.readFileSync(path.join(out, 'cwd.txt'), 'utf8').trim(), fs.realpathSync(dir))
  })

  it('gives the hook exactly the environment it is handed, and nothing else', { skip: !fs.existsSync('/proc/self/environ') }, async () => {
    // The shell's own starting environment, as the kernel handed it over, before sh adds anything.
    writeHook(dir, 'session-started', '#!/bin/sh\n/bin/cat /proc/$$/environ > "$OUT/env.bin"\n')
    const env = { OUT: out, HOOK_MARK: 'yes', SPACED: 'a b c' }
    const result = await runHook({ dir, event: 'session-started', payload: {}, env, uid })
    assert.equal(result.ok, true, result.detail)
    const seen = Object.fromEntries(
      fs
        .readFileSync(path.join(out, 'env.bin'), 'utf8')
        .split('\0')
        .filter(Boolean)
        .map((entry) => [entry.slice(0, entry.indexOf('=')), entry.slice(entry.indexOf('=') + 1)])
    )
    assert.deepEqual(seen, env)
  })

  it('blanks any desk secret that was left in the environment it is handed', { skip: !fs.existsSync('/proc/self/environ') }, async () => {
    writeHook(dir, 'session-started', '#!/bin/sh\n/bin/cat /proc/$$/environ > "$OUT/env.bin"\n')
    const env = { OUT: out, SLACK_BOT_TOKEN: 'xoxb-secret', LINEAR_API_KEY: 'lin_secret' }
    await runHook({ dir, event: 'session-started', payload: {}, env, uid })
    const text = fs.readFileSync(path.join(out, 'env.bin'), 'utf8')
    assert.doesNotMatch(text, /xoxb-secret|lin_secret/)
    assert.match(text, /(^|\0)SLACK_BOT_TOKEN=(\0|$)/)
  })

  it('reports a non-zero exit with the last 500 characters of its output', async () => {
    writeHook(
      dir,
      'tickets-created',
      '#!/bin/sh\ni=0\nwhile [ $i -lt 300 ]; do echo "line $i"; i=$((i+1)); done\necho "tail-marker" >&2\nexit 3\n'
    )
    const result = await runHook({ dir, event: 'tickets-created', payload: {}, env: {}, uid })
    assert.equal(result.ran, true)
    assert.equal(result.ok, false)
    assert.ok(result.detail.length <= 500, String(result.detail.length))
    assert.match(result.detail, /line 299\s+tail-marker\s*$/)
    assert.doesNotMatch(result.detail, /line 0\n/)
  })

  it('says how it exited when a failing hook printed nothing', async () => {
    writeHook(dir, 'tickets-created', '#!/bin/sh\nexit 4\n')
    const result = await runHook({ dir, event: 'tickets-created', payload: {}, env: {}, uid })
    assert.equal(result.ok, false)
    assert.match(result.detail, /code 4/)
  })

  it('kills a hook that runs past the timeout, children included, and says so', async () => {
    writeHook(dir, 'session-closed', '#!/bin/sh\necho started\n/bin/sleep 20\necho finished\n')
    const began = Date.now()
    const result = await runHook({ dir, event: 'session-closed', payload: {}, env: {}, uid, timeoutMs: 300 })
    const took = Date.now() - began
    assert.equal(result.ran, true)
    assert.equal(result.ok, false)
    assert.match(result.detail, /stopped after 300 ms/)
    assert.match(result.detail, /started/)
    assert.doesNotMatch(result.detail, /finished/)
    assert.ok(took < 5000, `took ${took} ms`)
  })

  it('does not spawn a hook that fails the check', async () => {
    writeHook(dir, 'session-closed', '#!/bin/sh\nexit 0\n', 0o600)
    let spawned = 0
    const spawnImpl = (...args) => {
      spawned += 1
      return spawn(...args)
    }
    const result = await runHook({ dir, event: 'session-closed', payload: {}, env: {}, spawnImpl, uid })
    assert.deepEqual(result, { ran: false, ok: false, detail: checkHook({ dir, event: 'session-closed', uid }).reason })
    assert.equal(spawned, 0)
  })

  it('spawns the file itself, with no shell and no arguments', async () => {
    const file = writeHook(dir, 'session-closed', '#!/bin/sh\nexit 0\n')
    const seen = []
    const spawnImpl = (command, args, options) => {
      seen.push({ command, args, shell: options.shell, cwd: options.cwd, env: options.env })
      return spawn(command, args, options)
    }
    const result = await runHook({ dir, event: 'session-closed', payload: {}, env: { A: '1' }, spawnImpl, uid })
    assert.equal(result.ok, true)
    assert.deepEqual(seen, [{ command: file, args: [], shell: false, cwd: dir, env: { A: '1' } }])
  })

  it('survives a hook that never reads a large payload', async () => {
    writeHook(dir, 'tickets-created', '#!/bin/sh\nexit 0\n')
    const payload = { blob: 'x'.repeat(2 * 1024 * 1024) }
    const result = await runHook({ dir, event: 'tickets-created', payload, env: {}, uid })
    assert.equal(result.ran, true)
    assert.equal(result.ok, true)
  })

  it('never throws: spawn throwing, spawn failing, a payload that is not JSON', async () => {
    writeHook(dir, 'session-closed', '#!/bin/sh\nexit 0\n')
    const throwing = () => {
      throw new Error('spawn exploded')
    }
    const thrown = await runHook({ dir, event: 'session-closed', payload: {}, env: {}, spawnImpl: throwing, uid })
    assert.equal(thrown.ran, false)
    assert.match(thrown.detail, /spawn exploded/)

    const failing = (command, args, options) => spawn(path.join(dir, 'no-such-file'), args, options)
    const failed = await runHook({ dir, event: 'session-closed', payload: {}, env: {}, spawnImpl: failing, uid })
    assert.equal(failed.ran, false)
    assert.equal(failed.ok, false)
    assert.match(failed.detail, /ENOENT/)

    const circular = {}
    circular.self = circular
    let spawned = 0
    const counting = (...args) => {
      spawned += 1
      return spawn(...args)
    }
    const unserialisable = await runHook({ dir, event: 'session-closed', payload: circular, env: {}, spawnImpl: counting, uid })
    assert.equal(unserialisable.ran, false)
    assert.match(unserialisable.detail, /JSON/)
    assert.equal(spawned, 0)

    const badEvent = await runHook({ dir, event: '../x', payload: {}, env: {}, uid })
    assert.equal(badEvent.ran, false)
  })
})
