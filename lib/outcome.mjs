/**
 * What the person who filed the ticket is told, on their ticket.
 *
 * A requester never sees the Slack channel, so a comment on their ticket is the only place they learn
 * that work started and what came of it. It is a courtesy: a comment that cannot be posted is
 * logged and reported as not sent, and never undoes or blocks the work itself.
 */

import { commentOnJiraIssue } from './jira.mjs'
import { createComment } from './linear.mjs'

const REPORT_MAX = 1500
/** A reason typed in Slack is one line of context on a ticket, not an essay. */
const REASON_MAX = 500

export function buildStartedComment({ approverName } = {}) {
  const who = String(approverName ?? '').trim()
  const opening = who
    ? `${who} has started work on this ticket.`
    : 'Work has started on this ticket.'
  return `${opening} It is running on their own computer; the outcome is posted here when it is done.`
}

/**
 * What a requester is told when their ticket is turned down, or closed without being started.
 * The ticket is the only window they have: with nothing said, a decision and a switched-off
 * computer look exactly alike, and they wait for an answer that is never coming.
 */
export function buildDismissedComment() {
  return [
    'This ticket was not picked up, and nothing has run on it.',
    '',
    'If it still matters, raise it with whoever runs the desk.',
  ].join('\n')
}

/**
 * What the ticket says when QA has failed the task and it is going to be done again.
 *
 * Everyone who can see the ticket reads this, so it says what happened in product terms and
 * nothing else: no branch, no session, no attempt number, and none of the desk's own words.
 * The reason is whatever the approver typed in Slack, passed on as the context it is.
 */
export function buildQaFailedComment({ reason } = {}) {
  const said = String(reason ?? '').trim().slice(0, REASON_MAX)
  const opening = 'QA failed on this task and it needs to be revisited.'
  return said ? `${opening}\n\nReason given: ${said}` : opening
}

export function buildClosedComment({ commits, branch, lastReport, mode } = {}) {
  const list = (Array.isArray(commits) ? commits : []).filter((line) => String(line ?? '').trim())
  const where = String(branch ?? '').trim() || 'an unnamed branch'
  const lines = ['Work on this ticket is finished.', '']

  lines.push(
    mode === 'in-place'
      ? `Done in the project's own checkout, on branch \`${where}\`.`
      : `Done on branch \`${where}\`.`
  )
  lines.push('')

  if (list.length > 0) {
    // In the project's own checkout the range is "since this session started", which is the
    // most that can honestly be said: the owner commits in that checkout too.
    lines.push(
      mode === 'in-place' ? 'Commits on that branch since this session started:' : 'Commits:'
    )
    for (const line of list) lines.push(`- ${line}`)
  } else {
    lines.push('No commits were made.')
  }

  const report = String(lastReport ?? '').trim()
  if (report) {
    lines.push('', 'Report:', '', report.slice(0, REPORT_MAX))
  }

  return lines.join('\n')
}

/**
 * Comments on the ticket a session came from. Returns whether a comment was posted; never
 * throws. Returns false, without calling Linear, when there is nothing to comment on: no
 * ticket behind the session, no API key, or the project turned requester notes off.
 */
export async function notifyRequester({
  apiKey,
  jira = null,
  project,
  session,
  kind,
  details = {},
  fetchImpl = fetch,
  commentJira = commentOnJiraIssue,
  log = console.error,
}) {
  const issueId = session?.issueId
  if (!issueId) return false
  // The ticket's own tracker, with that tracker's own credentials: a Jira project is never
  // commented on through Linear, whatever keys this computer happens to hold.
  const inJira = project?.intake?.kind === 'jira'
  if (inJira ? !jira : !apiKey) return false
  if (project?.notifyRequester === false) return false

  let body
  if (kind === 'started') body = buildStartedComment(details)
  else if (kind === 'closed') body = buildClosedComment(details)
  else if (kind === 'dismissed') body = buildDismissedComment(details)
  else if (kind === 'qa-failed') body = buildQaFailedComment(details)
  else {
    log(`ticket-desk: not commenting on ${session.identifier ?? issueId}: unknown kind "${kind}"`)
    return false
  }

  try {
    if (inJira) await commentJira(jira, { issueId, body })
    else await createComment(apiKey, { issueId, body, fetchImpl })
    return true
  } catch (error) {
    log(
      `ticket-desk: could not comment on ${session.identifier ?? issueId} in ${inJira ? 'Jira' : 'Linear'}: ${error.message}`
    )
    return false
  }
}
