/**
 * The Slack card a ticket becomes, whichever tracker it came from.
 *
 * Every piece of ticket text is escaped before it reaches a block: a ticket is untrusted data,
 * so nothing in it can ping a channel, forge a link or break out of the block it sits in.
 * Blocks, wording and action ids match the original WindowShop webhook card, so one Slack
 * handler serves cards from the cloud webhook and cards from this daemon's own poll intake.
 */

import { extractAttachments } from './linear-attachments.mjs'

const DESCRIPTION_EXCERPT = 2400
const SECTION_MAX = 3000
const SEPARATOR = '  ·  '

export function escapeSlack(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

/** Cuts to length without leaving a half-written escape such as `&l` at the end. */
function cut(text, max) {
  if (text.length <= max) return text
  return text.slice(0, max).replace(/&[a-z]{0,4}$/, '')
}

const context = (text) => ({ type: 'context', elements: [{ type: 'mrkdwn', text }] })

function button({ actionId, label, value, style }) {
  return {
    type: 'button',
    ...(style ? { style } : {}),
    action_id: actionId,
    value,
    text: { type: 'plain_text', text: label },
  }
}

/** Where a ticket can say it lives. Anything else is treated as Linear, the desk's first tracker. */
const TRACKERS = new Set(['Linear', 'Jira'])

export function buildTicketCard(ticket = {}, { projectId, note } = {}) {
  const identifier = escapeSlack(ticket.identifier)
  const title = escapeSlack(ticket.title)
  const description = String(ticket.description ?? '')
  const attachments = extractAttachments(description)

  const excerpt = escapeSlack(description.slice(0, DESCRIPTION_EXCERPT))
  const body = excerpt.trim() ? excerpt : '_No description._'
  const blocks = [
    {
      type: 'section',
      text: { type: 'mrkdwn', text: cut(`*${identifier} · ${title}*\n${body}`, SECTION_MAX) },
    },
  ]

  const creator = escapeSlack(ticket.creator).trim()
  const priority = escapeSlack(ticket.priority).trim()
  const url = escapeSlack(ticket.url).trim()
  const source = [
    creator ? `From ${creator}` : '',
    priority ? `Priority: ${priority}` : '',
    url ? `<${url}|Open in ${TRACKERS.has(ticket.source) ? ticket.source : 'Linear'}>` : '',
  ].filter(Boolean)
  if (source.length > 0) blocks.push(context(source.join(SEPARATOR)))

  if (attachments.length > 0) {
    const names = attachments.map((file) => escapeSlack(file.name)).join(', ')
    blocks.push(
      context(
        `:paperclip: ${attachments.length} file(s): ${names} — copies are posted in this thread when the PC is on.`
      )
    )
  }

  if (String(note ?? '').trim()) blocks.push(context(escapeSlack(note)))

  blocks.push({
    type: 'actions',
    elements: [
      button({
        actionId: 'ticket_start',
        label: 'Start work',
        value: ticket.identifier,
        style: 'primary',
      }),
      button({ actionId: 'ticket_dismiss', label: 'Dismiss', value: ticket.identifier }),
    ],
  })
  blocks.push(
    context('Press *Start work*, or reply in this thread with instructions to start with them.')
  )

  return {
    text: `New ticket ${identifier}: ${title}`,
    blocks,
    metadata: {
      // Kept as `windowshop_ticket` so cards posted before this repo existed still resolve.
      event_type: 'windowshop_ticket',
      event_payload: {
        id: ticket.id ?? null,
        identifier: ticket.identifier ?? null,
        title: ticket.title ?? '',
        url: ticket.url ?? '',
        attachments: attachments.length,
        project: projectId ?? null,
      },
    },
  }
}
