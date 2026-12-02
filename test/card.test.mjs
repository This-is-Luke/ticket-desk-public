import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { buildTicketCard } from '../lib/card.mjs'

const ticket = (overrides = {}) => ({
  id: 'issue-uuid-1',
  identifier: 'DT-7',
  title: 'Fix the tide chart',
  description: 'The chart reads backwards after midnight.',
  url: 'https://linear.app/acme/issue/DT-7',
  creator: 'Rosa',
  priority: 'Urgent',
  ...overrides,
})

const sectionOf = (card) => card.blocks.find((block) => block.type === 'section').text.text
const contexts = (card) =>
  card.blocks.filter((block) => block.type === 'context').map((block) => block.elements[0].text)

describe('ticket card: the blocks', () => {
  it('carries the heading, the description, the source line and the buttons', () => {
    const card = buildTicketCard(ticket(), { projectId: 'dawn-maps' })

    assert.equal(card.text, 'New ticket DT-7: Fix the tide chart')
    assert.equal(
      sectionOf(card),
      '*DT-7 · Fix the tide chart*\nThe chart reads backwards after midnight.'
    )
    assert.ok(
      contexts(card).includes(
        'From Rosa  ·  Priority: Urgent  ·  <https://linear.app/acme/issue/DT-7|Open in Linear>'
      )
    )
    assert.equal(
      contexts(card).at(-1),
      'Press *Start work*, or reply in this thread with instructions to start with them.'
    )

    const actions = card.blocks.find((block) => block.type === 'actions')
    assert.deepEqual(
      actions.elements.map((element) => [element.action_id, element.text.text, element.value]),
      [
        ['ticket_start', 'Start work', 'DT-7'],
        ['ticket_dismiss', 'Dismiss', 'DT-7'],
      ]
    )
    assert.equal(actions.elements[0].style, 'primary')
    assert.equal(actions.elements[1].style, undefined)
  })

  it('keeps the metadata the thread handler reads', () => {
    const card = buildTicketCard(ticket({ description: '[a](https://uploads.linear.app/x/plan.pdf)' }), {
      projectId: 'dawn-maps',
    })

    assert.equal(card.metadata.event_type, 'windowshop_ticket')
    assert.deepEqual(card.metadata.event_payload, {
      id: 'issue-uuid-1',
      identifier: 'DT-7',
      title: 'Fix the tide chart',
      url: 'https://linear.app/acme/issue/DT-7',
      attachments: 1,
      project: 'dawn-maps',
    })
  })

  it('says so when there is no description, and omits empty source parts', () => {
    const card = buildTicketCard(
      ticket({ description: '', creator: '', priority: '', url: '' }),
      { projectId: 'dawn-maps' }
    )

    assert.equal(sectionOf(card), '*DT-7 · Fix the tide chart*\n_No description._')
    // Nothing is left to say about the source, so that line is not posted at all.
    assert.deepEqual(contexts(card), [
      'Press *Start work*, or reply in this thread with instructions to start with them.',
    ])
  })

  it('lists the attached files and the optional note as their own lines', () => {
    const description =
      'See [plan.pdf](https://uploads.linear.app/a/plan.pdf) and ![shot.png](https://uploads.linear.app/b/shot.png)'
    const card = buildTicketCard(ticket({ description }), {
      projectId: 'dawn-maps',
      note: 'Filed 2026-11-27 09:04 UTC while this PC was off.',
    })

    assert.ok(
      contexts(card).includes(
        ':paperclip: 2 file(s): plan.pdf, shot.png — copies are posted in this thread when the PC is on.'
      )
    )
    assert.ok(contexts(card).includes('Filed 2026-11-27 09:04 UTC while this PC was off.'))
    assert.equal(card.metadata.event_payload.attachments, 2)
  })

  it('has no attachment line and no note line when there is nothing to show', () => {
    const card = buildTicketCard(ticket(), { projectId: 'dawn-maps' })
    assert.ok(!contexts(card).some((text) => text.includes(':paperclip:')))
    assert.equal(card.blocks.filter((block) => block.type === 'context').length, 2)
  })
})

describe('ticket card: ticket text cannot act', () => {
  it('cannot ping the channel or a person', () => {
    const card = buildTicketCard(
      ticket({
        title: 'urgent <!channel> please',
        description: 'ask <@U123> and <!here> about it',
        creator: '<!everyone>',
      }),
      { projectId: 'dawn-maps' }
    )

    // Only what Slack renders matters here; the metadata is data for the thread handler.
    const rendered = `${card.text}${JSON.stringify(card.blocks)}`
    for (const ping of ['<!channel>', '<!here>', '<@U123>', '<!everyone>']) {
      assert.ok(!rendered.includes(ping), `${ping} survived into the card`)
    }
    assert.ok(sectionOf(card).includes('&lt;!channel&gt;'))
    assert.ok(sectionOf(card).includes('&lt;@U123&gt;'))
    assert.equal(card.text, 'New ticket DT-7: urgent &lt;!channel&gt; please')
  })

  it('cannot break out of a block or forge a link', () => {
    const card = buildTicketCard(
      ticket({
        description: 'click [here](https://evil.test/steal) & <https://evil.test|trust me>',
      }),
      { projectId: 'dawn-maps' }
    )

    const section = sectionOf(card)
    // Markdown link syntax stays literal text: the card never turns ticket text into a link.
    assert.ok(section.includes('[here](https://evil.test/steal)'))
    assert.ok(!section.includes('<https://evil.test/steal|here>'))
    assert.ok(!section.includes('<https://evil.test|trust me>'))
    assert.ok(!section.includes('<'))
    assert.ok(section.includes('&amp;'))
  })

  it('cannot escape the Open in Linear link with a crafted url', () => {
    const card = buildTicketCard(
      ticket({ url: 'https://evil.test/x|Click>*not a link*<https://evil.test' }),
      { projectId: 'dawn-maps' }
    )
    const source = contexts(card).find((text) => text.startsWith('From '))
    assert.ok(source.endsWith('|Open in Linear>'))
    assert.equal(source.match(/</g).length, 1)
    assert.ok(source.includes('&gt;'))
  })

  it('cuts a very long description and never leaves a half-written escape', () => {
    const card = buildTicketCard(ticket({ description: '<'.repeat(5000) }), {
      projectId: 'dawn-maps',
    })
    const section = sectionOf(card)

    assert.ok(section.length <= 3000, `section was ${section.length} characters`)
    assert.ok(section.endsWith('&lt;'))
    assert.ok(!/&[a-z]{0,4}$/.test(section.replace(/&lt;$/, '')))
  })

  it('keeps the description excerpt to 2400 characters of ticket text', () => {
    const card = buildTicketCard(ticket({ description: 'a'.repeat(5000) }), {
      projectId: 'dawn-maps',
    })
    const body = sectionOf(card).split('\n')[1]
    assert.equal(body.length, 2400)
  })
})
