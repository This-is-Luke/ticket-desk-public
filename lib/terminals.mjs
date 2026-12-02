import fs from 'node:fs'
import path from 'node:path'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[89ab0-9a-f]{12}$/i

// The terminals lib/platform.mjs opens a window with, and the argument each one is asked for
// its own window by. A window this daemon opened has both its program name and that argument.
const LAUNCHERS = {
  ptyxis: '--new-window',
  'gnome-terminal': '--window',
  konsole: '--separate',
  xterm: '-e',
}

/**
 * Picks out the processes that belong to one session's terminal windows: the `tail` that
 * follows its log, and a `claude --resume <id>` Leon is driving by hand. Matching is on the
 * exact argument list, never on a substring, so no other process can be caught by accident.
 * The headless turn (`claude -p …`) is the daemon's own child and is not this function's job.
 */
export function sessionProcesses(processes, { logFile, sessionId }) {
  const validSession = UUID.test(String(sessionId ?? ''))
  const follower = ['tail', '-n', '+1', '-f', logFile]
  const endsWith = (args, tail) =>
    args.length >= tail.length && tail.every((value, index) => args[args.length - tail.length + index] === value)

  return processes
    .filter(({ args }) => {
      // The window this daemon opened is its own terminal process, with the command as its tail.
      const launcher = LAUNCHERS[path.basename(args[0] ?? '')]
      const ownWindow = launcher !== undefined && args.includes(launcher)
      if (logFile && endsWith(args, follower) && (args.length === follower.length || ownWindow)) {
        return true
      }
      // The daemon's own headless turn is `claude -p …`, where the flag sits immediately
      // after the program it belongs to. A terminal that uses -p for a window property
      // (konsole asks for its tab title that way) is a window, not that turn.
      const headlessTurn = args[1] === '-p'
      if (!validSession || headlessTurn) return false
      if (!endsWith(args, ['--resume', sessionId])) return false
      const bareClaude = args.length <= 4 && args.slice(0, 2).some((arg) => path.basename(arg) === 'claude')
      return bareClaude || ownWindow
    })
    .map(({ pid }) => pid)
}

/** This user's running processes, as { pid, args }. Unreadable entries are skipped. */
export function listProcesses() {
  const found = []
  // No /proc (macOS): nothing can be listed, so nothing is closed, and the caller reports zero.
  if (!fs.existsSync('/proc')) return found
  for (const entry of fs.readdirSync('/proc')) {
    if (!/^[0-9]+$/.test(entry)) continue
    try {
      if (fs.statSync(`/proc/${entry}`).uid !== process.getuid()) continue
      const args = fs.readFileSync(`/proc/${entry}/cmdline`, 'utf8').split('\0').filter(Boolean)
      if (args.length > 0) found.push({ pid: Number(entry), args })
    } catch {
      // the process ended while we were looking
    }
  }
  return found
}

/** Ends a session's terminal windows by ending the command each one is running. */
export function closeSessionTerminals({ logFile, sessionId }) {
  const pids = sessionProcesses(listProcesses(), { logFile, sessionId })
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGTERM')
    } catch {
      // already gone
    }
  }
  return pids.length
}
