import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

test('`ship` in a thread asks for the ship card again', async () => {
  const source = fs.readFileSync(new URL('../lib/router.mjs', import.meta.url), 'utf8')
  assert.match(source, /if \(command === 'ship'\) return \{ kind: 'ship-offer', threadTs: event\.thread_ts, projectId \}/)
})

test('the daemon keeps each turn\'s verdict whole, and `ship` re-offers the card only on a ready one', () => {
  const source = fs.readFileSync(new URL('../daemon.mjs', import.meta.url), 'utf8')
  assert.match(source, /session\.shipReady = parseShipVerdict\(result\.text\)\.ready/)
  assert.match(source, /route\.kind === 'ship-offer'/)
  const handler = source.slice(source.indexOf('async function offerShipAgain'), source.indexOf('async function offerShipAgain') + 2500)
  assert.match(handler, /shipReady !== true/)
  assert.match(handler, /running\.has\(threadTs\)/)
  assert.match(handler, /shipping\.has\(threadTs\)/)
  assert.match(handler, /offerShip\(/)
})
