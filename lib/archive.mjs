import fs from 'node:fs'
import path from 'node:path'

function plain(text) {
  return String(text ?? '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .trim()
}

function when(ts) {
  const ms = Number(String(ts).split('.')[0]) * 1000
  return Number.isFinite(ms) ? new Date(ms).toISOString().replace('T', ' ').slice(0, 16) : '?'
}

function speaker(message, approverIds) {
  if (message.bot_id) return 'Desk'
  return approverIds.includes(message.user) ? 'Approver' : `Someone else (${message.user ?? 'unknown'})`
}

/**
 * The record a closed session leaves behind: what it was for, what was committed, and the
 * whole Slack conversation, so the work can be understood later without the thread.
 */
export function buildArchive({ session, card, closedAt, commits, diffStat, worktree, messages, approverIds, handover = '', merged = '' }) {
  const firstRequest = plain(messages.find((message) => !message.bot_id)?.text).split('\n')[0]
  const title = card?.title || firstRequest.slice(0, 100) || '(no title)'
  const lines = [
    `# ${session.identifier} — ${title}`,
    '',
    `- **Origin:** ${session.direct ? 'Started by an approver from Slack' : `Linear ticket${card?.url ? ` — ${card.url}` : ''}`}`,
    `- **Closed:** ${closedAt}`,
    `- **Branch:** \`${session.branch}\` (kept)`,
    `- **Worktree:** ${worktree.removed ? 'removed' : `kept at \`${session.dir}\` because ${worktree.reason}`}`,
    `- **Claude session:** \`${session.sessionId}\``,
    ...(merged ? [`- **Merged:** ${merged}`] : []),
    '',
    // Written by the session itself in a turn that could no longer change anything. It is the
    // first thing a later reader needs, so it comes before the commits and the conversation.
    ...(handover ? ['## Handover', '', handover, ''] : []),
    '## What was committed',
    '',
    ...(commits.length > 0
      ? [...commits.map((commit) => `- ${commit}`), '', diffStat ? `Total: ${diffStat.trim()}` : '']
      : ['No commits were made on this branch.']),
    '',
    '## The conversation',
    '',
  ]
  for (const message of messages) {
    const text = plain(message.text)
    const files = (message.files ?? []).map((file) => file.title || file.name).filter(Boolean)
    if (!text && files.length === 0) continue
    lines.push(`**${speaker(message, approverIds)}** · ${when(message.ts)}`, '')
    if (text) lines.push(text, '')
    if (files.length > 0) lines.push(`_Files: ${files.join(', ')}_`, '')
  }
  return `${lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()}\n`
}

/** `<dir>/<date>-<session>.md`, with -2, -3… when that session was closed before on the same day. */
export function archivePath(dir, identifier, closedAt) {
  const base = `${String(closedAt).slice(0, 10)}-${identifier}`
  let candidate = path.join(dir, `${base}.md`)
  for (let n = 2; fs.existsSync(candidate); n += 1) candidate = path.join(dir, `${base}-${n}.md`)
  return candidate
}

/** Writes the record, and a copy of the session's full log beside it when there is one. */
export function writeArchive({ dir, identifier, closedAt, text, logFile }) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = archivePath(dir, identifier, closedAt)
  fs.writeFileSync(file, text, { mode: 0o600, flag: 'wx' })
  let log = null
  if (logFile && fs.existsSync(logFile)) {
    log = file.replace(/\.md$/, '.log')
    fs.copyFileSync(logFile, log)
    fs.chmodSync(log, 0o600)
  }
  return { file, log }
}
