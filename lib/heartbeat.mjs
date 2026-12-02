import crypto from 'node:crypto'

/** One signed "this PC is on" message. The signature covers exactly the body that is sent. */
export function buildHeartbeatRequest({ secret, now = Date.now() }) {
  const body = JSON.stringify({ sentAt: now })
  return {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-desk-signature': crypto.createHmac('sha256', secret).update(body).digest('hex'),
    },
    body,
  }
}

/**
 * Reports in on a fixed beat for as long as the process lives. The cloud side decides what
 * silence means; this side only logs when the beat starts failing or recovers.
 */
export function startHeartbeat({ url, secret, intervalMs, fetchImpl = fetch, log = console }) {
  let healthy = null
  const beat = async () => {
    let ok = false
    let detail = ''
    try {
      const response = await fetchImpl(url, {
        ...buildHeartbeatRequest({ secret }),
        signal: AbortSignal.timeout(10_000),
      })
      ok = response.ok
      detail = String(response.status)
    } catch (error) {
      detail = error.message
    }
    if (ok !== healthy) {
      if (ok) log.info('ticket-desk: heartbeat accepted')
      else log.error(`ticket-desk: heartbeat refused or unreachable (${detail})`)
      healthy = ok
    }
  }
  beat()
  const timer = setInterval(beat, intervalMs)
  timer.unref()
  return { stop: () => clearInterval(timer) }
}
