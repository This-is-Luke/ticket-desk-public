/**
 * Wrapping up: a session writes a handover, its work is merged if the owner says so, and the
 * thread is closed with the handover at the top of its record.
 *
 * The handover is written in a turn that can no longer change anything, so what it describes
 * is exactly what the commits already hold.
 */

import { BASE_DENY } from './profile.mjs'

const HANDOVER_MAX = 8000

/** The same shape as planning: read and search, nothing else. */
export const HANDOVER_SETTINGS = Object.freeze({
  permissions: Object.freeze({
    allow: Object.freeze(['Read', 'Glob', 'Grep']),
    deny: Object.freeze([...new Set([...BASE_DENY, 'Bash', 'Edit', 'Write', 'NotebookEdit', 'WebFetch', 'WebSearch'])]),
  }),
})

export const HANDOVER_RULES = [
  'This session is being wrapped up. Your one remaining job is to write its handover.',
  'You can read and search, and nothing else: you cannot edit files or run commands now, so do not try.',
  'Write for someone picking this work up months from now with none of this conversation: plain English, specific, short.',
  'Say only what is true of the work as it stands. If something was not checked, say it was not checked.',
].join('\n')

export function buildHandoverPrompt({ identifier } = {}) {
  return [
    // The subject is this conversation's own work. Naming only the ticket sent a real session
    // off looking for the ticket instead of describing what it had just done.
    `Write the handover for the work you did in this conversation${identifier ? ` (it is filed as ${identifier})` : ''}. Describe what you yourself did and decided here; you do not need to look anything up. Do not change anything.`,
    '',
    'Use exactly these four headings, each followed by a few short bullet points:',
    '',
    '### What was done',
    '### Decisions',
    '### What is left',
    '### How to pick it up',
    '',
    'Under "Decisions" give each choice and its reason in one line. Under "How to pick it up" name the files and commands a person would start from. Answer with the handover only.',
  ].join('\n')
}

/** A handover is kept whole unless it runs away; then it is cut, and says so. */
export function cutHandover(text) {
  const whole = String(text ?? '').trim()
  if (whole.length <= HANDOVER_MAX) return whole
  return `${whole.slice(0, HANDOVER_MAX)}\n\n_(The handover was cut here: it ran to ${whole.length} characters.)_`
}

function escapeSlack(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

const button = (actionId, label, value, style) => ({
  type: 'button',
  ...(style ? { style } : {}),
  action_id: actionId,
  value,
  text: { type: 'plain_text', text: label },
})

/**
 * What finishing will do, in plain words, with the buttons that do it. `merge` is the result
 * of describeMerge, or null for a project that works in its own folder.
 */
export function buildWrapCard({ project, session, merge, value }) {
  const inPlace = session?.mode === 'in-place'
  const lines = [`*Wrap up ${escapeSlack(session.identifier)}*`]
  const buttons = []

  if (inPlace) {
    lines.push(`The work is already in the project’s own folder (\`${escapeSlack(project.repoDir)}\`), on \`${escapeSlack(session.branch)}\`, so there is nothing to merge.`)
  } else if (merge?.canMerge) {
    const count = merge.commits.length
    lines.push(
      `*Merge* \`${escapeSlack(merge.branch)}\` into \`${escapeSlack(merge.base)}\` in \`${escapeSlack(project.repoDir)}\` — ${count} commit${count === 1 ? '' : 's'}${merge.fastForward ? '' : ', as a merge commit because the main branch has moved on'}:`,
      ...merge.commits.slice(0, 15).map((commit) => `• ${escapeSlack(commit)}`),
      merge.diffStat ? `_${escapeSlack(merge.diffStat.trim())}_` : '',
      'This does not push anything. Post `push` in the channel afterwards if you want it on GitHub.'
    )
    buttons.push(button('wrap_merge', 'Merge and close', value, 'primary'))
  } else {
    lines.push(`*Not merging:* ${escapeSlack(merge?.reason || 'there is nothing to merge')}.`)
  }
  lines.push('Closing saves the handover with the record, updates the project’s ledger, and locks this thread.')
  buttons.push(button('wrap_skip', inPlace || !merge?.canMerge ? 'Close' : 'Close without merging', value))
  buttons.push(button('wrap_cancel', 'Cancel', value))

  return {
    text: `Wrap up ${session.identifier}`,
    blocks: [
      { type: 'section', text: { type: 'mrkdwn', text: lines.filter(Boolean).join('\n').slice(0, 2900) } },
      { type: 'actions', elements: buttons },
    ],
  }
}
