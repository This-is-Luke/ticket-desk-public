import fs from 'node:fs'
import path from 'node:path'
import { isLinearUploadUrl } from './linear-attachments.mjs'

const ALLOWED_TYPES = new Set(['.pdf', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.txt', '.md'])
const SLACK_FILE_HOST = 'files.slack.com'
const MAX_STEM = 80

function splitName(name) {
  const base = String(name ?? '').split(/[\\/]/).pop().replace(/^\.+/, '')
  const ext = path.extname(base).toLowerCase()
  return { stem: ext ? base.slice(0, -ext.length) : base, ext }
}

/** Documents and pictures only: nothing a session could be tricked into running. */
export function isAllowedType(name) {
  return ALLOWED_TYPES.has(splitName(name).ext)
}

/** A flat, predictable file name: no directories, no odd characters, numbered so names never clash. */
export function safeFileName(name, index) {
  const { stem, ext } = splitName(name)
  const clean = stem
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, MAX_STEM)
  const safeExt = /^\.[a-z0-9]{1,8}$/.test(ext) ? ext : ''
  return `${String(index).padStart(2, '0')}-${clean || 'file'}${safeExt}`
}

/** Decides which attachments to fetch and where each will be saved; the rest carry a reason. */
export function planDownloads(attachments, dir, { startAt = 1 } = {}) {
  const wanted = []
  const skipped = []
  attachments.forEach((attachment, position) => {
    if (!isAllowedType(attachment.name)) {
      skipped.push({ name: attachment.name, reason: 'file type not allowed' })
      return
    }
    wanted.push({ ...attachment, dest: path.join(dir, safeFileName(attachment.name, startAt + position)) })
  })
  return { wanted, skipped }
}

function isSlackFileUrl(candidate) {
  try {
    const url = new URL(String(candidate ?? ''))
    return url.protocol === 'https:' && url.hostname === SLACK_FILE_HOST
  } catch {
    return false
  }
}

/** Writes a response to disk, giving up — and leaving nothing behind — once it passes the limit. */
async function saveBody(response, dest, maxBytes) {
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => {})
    throw new Error(`too large (${declared} bytes; the limit is ${maxBytes})`)
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 })
  const partial = `${dest}.part`
  const out = fs.createWriteStream(partial, { mode: 0o600 })
  let received = 0
  try {
    for await (const chunk of response.body ?? []) {
      received += chunk.length
      if (received > maxBytes) throw new Error(`too large (over the ${maxBytes}-byte limit)`)
      if (!out.write(chunk)) await new Promise((resolve) => out.once('drain', resolve))
    }
    await new Promise((resolve, reject) => out.end((error) => (error ? reject(error) : resolve())))
    fs.renameSync(partial, dest)
  } catch (error) {
    out.destroy()
    fs.rmSync(partial, { force: true })
    throw error
  }
}

/** Fetches a file Linear is holding for a ticket. The API key goes to Linear's upload host only. */
export async function downloadLinearFile({ url, apiKey, dest, maxBytes, fetchImpl = fetch }) {
  if (!isLinearUploadUrl(url)) throw new Error('not a Linear upload — refusing to fetch it')
  if (!apiKey) throw new Error('LINEAR_API_KEY is not set on this PC, so Linear files cannot be fetched')
  const response = await fetchImpl(url, { headers: { authorization: apiKey }, redirect: 'follow' })
  if (!response.ok) throw new Error(`Linear refused the download (${response.status})`)
  await saveBody(response, dest, maxBytes)
}

/** Fetches a file Leon uploaded to the ticket channel. The bot token goes to Slack's file host only. */
export async function downloadSlackFile({ url, botToken, dest, maxBytes, fetchImpl = fetch }) {
  if (!isSlackFileUrl(url)) throw new Error('not a Slack file — refusing to fetch it')
  const response = await fetchImpl(url, {
    headers: { authorization: `Bearer ${botToken}` },
    redirect: 'follow',
  })
  if (!response.ok) throw new Error(`Slack refused the download (${response.status})`)
  if (String(response.headers.get('content-type') ?? '').startsWith('text/html')) {
    await response.body?.cancel().catch(() => {})
    throw new Error('Slack sent a sign-in page instead of the file: the app needs the files:read permission')
  }
  await saveBody(response, dest, maxBytes)
}

/** Copies a saved file into a Slack thread, so it can be read there. */
export async function uploadToSlack({ api, fetchImpl = fetch, channel, threadTs, file, title }) {
  const bytes = fs.readFileSync(file)
  const ticket = await api('files.getUploadURLExternal', {
    filename: path.basename(file),
    length: bytes.length,
  })
  if (!isSlackFileUrl(ticket.upload_url)) throw new Error('unexpected upload address from Slack')
  const sent = await fetchImpl(ticket.upload_url, {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body: bytes,
  })
  if (!sent.ok) throw new Error(`Slack refused the file bytes (${sent.status})`)
  await api('files.completeUploadExternal', {
    files: [{ id: ticket.file_id, title }],
    channel_id: channel,
    thread_ts: threadTs,
  })
}
