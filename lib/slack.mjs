/** Minimal Slack client: Web API calls plus a Socket Mode connection. No dependencies. */

/** Slack's read methods reject JSON bodies ("invalid_arguments"); they take form fields. */
const FORM_METHODS = new Set([
  'conversations.replies',
  'conversations.history',
  'files.getUploadURLExternal',
])

export function buildSlackRequest(token, method, body = {}) {
  const form = FORM_METHODS.has(method)
  return {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': form
        ? 'application/x-www-form-urlencoded; charset=utf-8'
        : 'application/json; charset=utf-8',
    },
    body: form
      ? new URLSearchParams(Object.entries(body).map(([k, v]) => [k, String(v)])).toString()
      : JSON.stringify(body),
  }
}

export async function slackApi(token, method, body = {}) {
  const response = await fetch(`https://slack.com/api/${method}`, buildSlackRequest(token, method, body))
  const result = await response.json().catch(() => ({}))
  if (!response.ok || result.ok !== true) {
    throw new Error(`Slack ${method} failed: ${result.error ?? response.status}`)
  }
  return result
}

/**
 * Keeps a Socket Mode connection open for as long as the process lives.
 * Every envelope is acknowledged immediately (Slack allows three seconds), then handed on.
 * Slack asks for a reconnect roughly hourly; drops are retried with a capped backoff.
 */
export function openSocket({ appToken, onEnvelope, log = console }) {
  let attempt = 0
  let stopped = false
  let socket = null

  const connect = async () => {
    if (stopped) return
    try {
      const { url } = await slackApi(appToken, 'apps.connections.open')
      socket = new WebSocket(url)
      socket.addEventListener('open', () => {
        attempt = 0
        log.info('ticket-desk: connected to Slack')
      })
      socket.addEventListener('message', (message) => {
        let envelope
        try {
          envelope = JSON.parse(String(message.data))
        } catch {
          return
        }
        if (envelope.type === 'disconnect') {
          socket.close()
          return
        }
        if (envelope.envelope_id) socket.send(JSON.stringify({ envelope_id: envelope.envelope_id }))
        if (envelope.payload) {
          Promise.resolve(onEnvelope(envelope)).catch((error) =>
            log.error('ticket-desk: handler failed', error)
          )
        }
      })
      socket.addEventListener('close', retry)
      socket.addEventListener('error', () => socket.close())
    } catch (error) {
      log.error('ticket-desk: could not connect to Slack:', error.message)
      retry()
    }
  }

  const retry = () => {
    if (stopped) return
    attempt += 1
    setTimeout(connect, Math.min(60_000, 1000 * 2 ** Math.min(attempt, 6)))
  }

  connect()
  return {
    stop() {
      stopped = true
      socket?.close()
    },
  }
}
