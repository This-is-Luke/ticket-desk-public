import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { sessionProcesses } from '../lib/terminals.mjs'

const SESSION = '0b6f4c1e-8f0a-4d3e-9c57-2a1d5e7b9f10'
const LOG = '/state/logs/WS-7.log'

describe('close: the terminal window itself is found, not only the command inside it', () => {
  const processes = [
    { pid: 20, args: ['ptyxis', '--new-window', '-T', 'Ticket WS-7', '--', 'tail', '-n', '+1', '-f', LOG] },
    { pid: 21, args: ['ptyxis', '--new-window', '-T', 'Session WS-7', '-d', '/trees/WS-7', '--', '/home/leon/.local/bin/claude', '--resume', SESSION] },
    { pid: 22, args: ['ptyxis', '--new-window', '-T', 'Ticket WS-8', '--', 'tail', '-n', '+1', '-f', '/state/logs/WS-8.log'] },
    { pid: 23, args: ['ptyxis'] },
    { pid: 24, args: ['/usr/bin/ptyxis', '--gapplication-service'] },
    { pid: 25, args: ['kitty', '--', 'tail', '-n', '+1', '-f', LOG] },
  ]

  it('picks the windows this daemon opened for the session', () => {
    assert.deepEqual(sessionProcesses(processes, { logFile: LOG, sessionId: SESSION }), [20, 21])
  })

  it('leaves every other terminal alone, including Leon’s own', () => {
    const found = sessionProcesses(processes, { logFile: LOG, sessionId: SESSION })
    for (const pid of [22, 23, 24, 25]) assert.equal(found.includes(pid), false, String(pid))
  })
})
