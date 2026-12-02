import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { buildShipCard, parseShipButtonValue, shipButtonValue, shipVariant } from '../lib/ship.mjs'
import { validateProjects } from '../lib/projects.mjs'

const TOKEN = 'a'.repeat(32)
const base = { id: 'alpha', name: 'Alpha', channelId: 'C0123ABCD', repoDir: '/abs/repos', mode: 'workspace', worktreeRoot: '/abs/tickets' }
const check = (ship) => validateProjects([{ ...base, ship }], { profileNames: ['generic'] })[0].ship
const VARIANTS = [
  { id: 'fast', label: 'Fast dev', description: 'merges without waiting for the pull request checks' },
  { id: 'tested', label: 'Tested dev' },
]

test('ship variants are optional, and a project without them keeps its single button', () => {
  assert.equal(check({ script: '/cfg/ship' }).variants, undefined)
  assert.deepEqual(check({ script: '/cfg/ship', variants: VARIANTS }).variants, [
    { id: 'fast', label: 'Fast dev', description: 'merges without waiting for the pull request checks' },
    { id: 'tested', label: 'Tested dev', description: '' },
  ])
})

test('ship variants are checked: ids, labels, descriptions, count and duplicates', () => {
  const bad = (variants, pattern) => assert.throws(() => check({ script: '/cfg/ship', variants }), pattern)
  bad([], /ship.variants must list 1 to 3/)
  bad('fast', /ship.variants must list 1 to 3/)
  bad([...VARIANTS, { id: 'c', label: 'C' }, { id: 'd', label: 'D' }], /ship.variants must list 1 to 3/)
  bad([{ id: 'Fast', label: 'x' }], /id must be/)
  bad([{ id: 'fast; rm', label: 'x' }], /id must be/)
  bad([{ id: 'fast', label: '' }], /label must be 1 to 30/)
  bad([{ id: 'fast', label: 'x'.repeat(31) }], /label must be 1 to 30/)
  bad([{ id: 'fast', label: 'x', description: 'y'.repeat(151) }], /description must be/)
  bad([{ id: 'fast', label: 'x', colour: 'red' }], /unknown key "colour"/)
  bad([{ id: 'fast', label: 'A' }, { id: 'fast', label: 'B' }], /more than once/)
})

test('a button value carries the token and, when there is one, the variant; anything else is refused', () => {
  assert.equal(shipButtonValue(TOKEN), TOKEN)
  assert.equal(shipButtonValue(TOKEN, 'fast'), `${TOKEN}:fast`)
  assert.deepEqual(parseShipButtonValue(TOKEN), { token: TOKEN, variant: null })
  assert.deepEqual(parseShipButtonValue(`${TOKEN}:fast`), { token: TOKEN, variant: 'fast' })
  assert.equal(parseShipButtonValue(`${TOKEN}:Fast`), null)
  assert.equal(parseShipButtonValue(`${TOKEN}:fast:more`), null)
  assert.equal(parseShipButtonValue('short:fast'), null)
  assert.equal(parseShipButtonValue(''), null)
  assert.equal(parseShipButtonValue(undefined), null)
})

test('the pressed variant must be one the project declares, and none may be pressed when it declares none', () => {
  const withVariants = { ship: { label: 'Send to dev', variants: VARIANTS.map((v) => ({ description: '', ...v })) } }
  const plain = { ship: { label: 'Send to dev' } }
  assert.deepEqual(shipVariant(withVariants, 'fast'), { ok: true, variant: withVariants.ship.variants[0] })
  assert.equal(shipVariant(withVariants, 'slow').ok, false)
  assert.equal(shipVariant(withVariants, null).ok, false)
  assert.deepEqual(shipVariant(plain, null), { ok: true, variant: null })
  assert.equal(shipVariant(plain, 'fast').ok, false)
})

test('a card with variants offers one button per variant, the first as the main one, then Not now', () => {
  const project = { ship: { label: 'Send to dev', variants: VARIANTS.map((v) => ({ description: '', ...v })) } }
  const card = buildShipCard({ project, session: { identifier: 'PROJ-12' }, targets: [{ name: 'repo-a', branch: 'ticket/proj-12', sha: 'b'.repeat(40), commits: ['one'] }], value: TOKEN })
  const buttons = card.blocks.find((block) => block.type === 'actions').elements
  assert.deepEqual(buttons.map((b) => [b.action_id, b.text.text, b.value, b.style ?? '']), [
    ['ship_go', 'Fast dev', `${TOKEN}:fast`, 'primary'],
    ['ship_go_2', 'Tested dev', `${TOKEN}:tested`, ''],
    ['ship_cancel', 'Not now', TOKEN, ''],
  ])
  const text = card.blocks[0].text.text
  assert.match(text, /\*Fast dev\*: merges without waiting for the pull request checks/)
  assert.doesNotMatch(text, /\*Tested dev\*:/)
})

test('a card without variants is the card it always was', () => {
  const card = buildShipCard({ project: { ship: { label: 'Send to dev' } }, session: { identifier: 'PROJ-12' }, targets: [], value: TOKEN })
  const buttons = card.blocks.find((block) => block.type === 'actions').elements
  assert.deepEqual(buttons.map((b) => [b.action_id, b.text.text, b.value]), [['ship_go', 'Send to dev', TOKEN], ['ship_cancel', 'Not now', TOKEN]])
})

test('the daemon splits the variant off before the store sees the token, and hands it to the script', () => {
  const source = fs.readFileSync(new URL('../daemon.mjs', import.meta.url), 'utf8')
  const handler = source.slice(source.indexOf('async function onShipButton'), source.indexOf('async function onShipButton') + 6000)
  assert.match(handler, /parseShipButtonValue\(route\.value\)/)
  assert.doesNotMatch(handler, /Pending\(route\.value/)
  assert.match(handler, /shipVariant\(project, /)
  assert.match(handler, /variant: chosen \? chosen\.id : null/)
})

test('Slack refuses a block whose buttons share an action id, so no ship card ever has two', () => {
  const variants = [{ id: 'a', label: 'A', description: '' }, { id: 'b', label: 'B', description: '' }, { id: 'c', label: 'C', description: '' }]
  for (const list of [undefined, variants.slice(0, 1), variants.slice(0, 2), variants]) {
    const card = buildShipCard({ project: { ship: { label: 'Send to dev', ...(list ? { variants: list } : {}) } }, session: { identifier: 'PROJ-12' }, targets: [], value: TOKEN })
    for (const block of card.blocks.filter((b) => b.type === 'actions')) {
      const ids = block.elements.map((e) => e.action_id)
      assert.equal(new Set(ids).size, ids.length, `duplicate action ids: ${ids.join(', ')}`)
    }
  }
})

test('every ship button a card can carry is routed as a press of ship', async () => {
  const { routeInteraction } = await import('../lib/router.mjs')
  const project = { id: 'alpha', channelId: 'C0ALPHA001', approvers: ['U1'] }
  const config = { allowedUserIds: ['U1'], projects: { byChannel: (id) => (id === 'C0ALPHA001' ? project : null), approversOf: () => ['U1'], desk: {} } }
  for (const action_id of ['ship_go', 'ship_go_2', 'ship_go_3']) {
    const route = routeInteraction(config, { type: 'block_actions', user: { id: 'U1' }, channel: { id: 'C0ALPHA001' }, message: { ts: '2.2', thread_ts: '1.1' }, actions: [{ action_id, value: `${TOKEN}:fast` }] })
    assert.equal(route.kind, 'ship-go', action_id)
    assert.equal(route.value, `${TOKEN}:fast`)
  }
})
