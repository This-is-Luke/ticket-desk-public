/**
 * Hooks: the owner's own programs, run on a few named events (invariant 13).
 *
 * A hook runs only from the owner's hooks folder, only under one of the fixed event names, and
 * only when nobody but the owner could have put it there or changed it: a regular file, not a
 * symlink, owned by the owner, and neither it nor its folder writable by anyone else. It is
 * started directly, with no shell and no arguments, and a hook failing never fails the work.
 */

import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { SECRET_ENV_KEYS } from './config.mjs'

export const HOOK_EVENTS = Object.freeze([
  'project-created',
  'tickets-created',
  'session-started',
  'session-closed',
  'qa-failed',
])

const DETAIL_MAX = 500
// A hook may print a great deal; only the tail is ever reported, so only a little is kept.
const OUTPUT_KEEP = 4 * DETAIL_MAX
// After a kill, how long to wait for the pipes to close before reporting anyway.
const KILL_GRACE_MS = 2000

const GROUP_OR_OTHER_WRITE = 0o022
const OWNER_EXECUTE = 0o100

function refuse(file, reason) {
  return { runnable: false, file, reason }
}

/**
 * Whether the hook for `event` may run. Every refusal says why, so `doctor` and the log can tell
 * the owner what to fix. Never throws.
 */
export function checkHook({ dir, event, fsImpl = fs, uid } = {}) {
  // The event name is checked against the fixed list before it is joined to any path, so a name
  // such as "../x" can never reach the file system.
  if (typeof event !== 'string' || !HOOK_EVENTS.includes(event)) {
    return refuse(null, `${JSON.stringify(event ?? null)} is not a hook event (${HOOK_EVENTS.join(', ')})`)
  }
  if (typeof dir !== 'string' || dir === '' || !path.isAbsolute(dir)) {
    return refuse(null, 'the hooks folder must be an absolute path')
  }
  const file = path.join(dir, event)
  if (!Number.isInteger(uid) || uid < 0) {
    return refuse(file, 'hooks need a user id to check ownership against, so none run here')
  }
  try {
    let folder
    try {
      folder = fsImpl.statSync(dir)
    } catch (error) {
      return refuse(file, `the hooks folder ${dir} cannot be read (${error.code ?? error.message})`)
    }
    if (!folder.isDirectory()) return refuse(file, `the hooks folder ${dir} is not a folder`)
    if (folder.mode & GROUP_OR_OTHER_WRITE) {
      return refuse(file, `the hooks folder ${dir} is writable by its group or others`)
    }

    let stat
    try {
      stat = fsImpl.lstatSync(file)
    } catch (error) {
      if (error.code === 'ENOENT') return refuse(file, `there is no hook for ${event}`)
      return refuse(file, `${file} cannot be read (${error.code ?? error.message})`)
    }
    if (stat.isSymbolicLink()) return refuse(file, `${file} is a symlink; a hook must be the file itself`)
    if (!stat.isFile()) return refuse(file, `${file} is not a regular file`)
    if (stat.uid !== uid) return refuse(file, `${file} is owned by user ${stat.uid}, not by this desk's user`)
    if (stat.mode & GROUP_OR_OTHER_WRITE) return refuse(file, `${file} is writable by its group or others`)
    if (!(stat.mode & OWNER_EXECUTE)) return refuse(file, `${file} is not executable by its owner`)
    return { runnable: true, file, reason: '' }
  } catch (error) {
    return refuse(file, `${file} could not be checked (${error.code ?? error.message})`)
  }
}

/**
 * The environment as handed over, with any desk secret it still holds blanked. The caller is
 * meant to pass `withoutSecrets(...)` already; this is the second lock on the same door.
 */
function hookEnv(env) {
  const copy = { ...(env ?? {}) }
  for (const key of SECRET_ENV_KEYS) {
    if (Object.hasOwn(copy, key)) copy[key] = ''
  }
  return copy
}

function tail(text) {
  return text.length > DETAIL_MAX ? text.slice(-DETAIL_MAX) : text
}

/** Runs the hook for `event` once. Resolves `{ ran, ok, detail }` and never throws. */
export async function runHook({
  dir,
  event,
  payload,
  env,
  spawnImpl = spawn,
  fsImpl = fs,
  uid,
  timeoutMs = 30000,
} = {}) {
  let check
  try {
    check = checkHook({ dir, event, fsImpl, uid })
  } catch (error) {
    return { ran: false, ok: false, detail: `the hook could not be checked (${error.message})` }
  }
  if (!check.runnable) return { ran: false, ok: false, detail: check.reason }

  let input
  try {
    input = JSON.stringify(payload ?? null)
  } catch (error) {
    return { ran: false, ok: false, detail: `the payload could not be written as JSON (${error.message})` }
  }

  return new Promise((resolve) => {
    let output = ''
    let settled = false
    let started = false
    let timedOut = false
    let timer = null
    let grace = null
    let child

    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(grace)
      resolve(result)
    }
    const collect = (chunk) => {
      output += String(chunk)
      if (output.length > OUTPUT_KEEP) output = output.slice(-OUTPUT_KEEP)
    }

    try {
      child = spawnImpl(check.file, [], {
        cwd: dir,
        env: hookEnv(env),
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
        // Its own process group, so a timeout stops whatever the hook started, not just the hook.
        detached: process.platform !== 'win32',
      })
    } catch (error) {
      finish({ ran: false, ok: false, detail: `the hook could not be started (${error.message})` })
      return
    }

    const kill = () => {
      try {
        if (process.platform !== 'win32' && Number.isInteger(child.pid)) process.kill(-child.pid, 'SIGKILL')
        else child.kill('SIGKILL')
      } catch {
        try {
          child.kill('SIGKILL')
        } catch {
          // Already gone.
        }
      }
    }

    child.once('spawn', () => {
      started = true
    })
    child.once('error', (error) => {
      if (!started) {
        finish({ ran: false, ok: false, detail: `the hook could not be started (${error.code ?? error.message})` })
      }
    })
    child.stdout?.on('data', collect)
    child.stderr?.on('data', collect)
    child.stdout?.on('error', () => {})
    child.stderr?.on('error', () => {})
    // A hook that exits without reading its payload closes the pipe; that is not a failure.
    child.stdin?.on('error', () => {})
    try {
      child.stdin?.end(input)
    } catch {
      // As above: the hook stopped listening.
    }

    child.once('close', (code, signal) => {
      const text = output.trimEnd()
      if (timedOut) {
        finish({ ran: true, ok: false, detail: tail(`${text}\n(stopped after ${timeoutMs} ms)`.trimStart()) })
      } else if (code === 0) {
        finish({ ran: true, ok: true, detail: tail(text) })
      } else {
        const how = signal ? `was stopped by ${signal}` : `exited with code ${code}`
        finish({ ran: true, ok: false, detail: text ? tail(text) : `the hook ${how}` })
      }
    })

    timer = setTimeout(() => {
      timedOut = true
      kill()
      // The pipes normally close at once; if something still holds them, report regardless.
      grace = setTimeout(() => {
        finish({ ran: true, ok: false, detail: tail(`${output.trimEnd()}\n(stopped after ${timeoutMs} ms)`.trimStart()) })
      }, KILL_GRACE_MS)
    }, timeoutMs)
  })
}
