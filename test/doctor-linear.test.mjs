import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { checkLinearHome } from '../lib/doctor.mjs'

const poll = { id: 'dawn-maps', name: 'Dawn Maps', intake: { kind: 'poll', teamKey: 'LEO', linearProject: 'Dawn Maps' } }
const webhook = { id: 'windowshop', name: 'WindowShop', intake: { kind: 'webhook', teamKeys: ['WS'] } }
const team = { id: 'team-1', key: 'LEO', name: 'Leon and Kira', states: [] }

/**
 * A Linear key can be limited to some teams. One that cannot see a project's team makes its
 * tickets invisible without any error anywhere, so the health check asks Linear directly.
 */
describe('doctor: can the Linear key actually see each project’s tickets?', () => {
  it('passes when the team and the Linear project are both visible', async () => {
    const check = await checkLinearHome(poll, { apiKey: 'k', findTeam: async () => team, findProject: async () => ({ id: 'p', name: 'Dawn Maps' }) })
    assert.equal(check.ok, true)
    assert.match(check.detail, /Dawn Maps/)
  })

  it('fails, and says the key is limited, when the team cannot be seen', async () => {
    const check = await checkLinearHome(poll, {
      apiKey: 'k',
      findTeam: async () => {
        throw new Error('Linear has no team with the key LEO')
      },
      findProject: async () => null,
    })
    assert.equal(check.ok, false)
    assert.match(check.detail, /LEO/)
    assert.match(check.fix, /key.*teams|teams.*key/i)
  })

  it('fails when the team is visible but the Linear project is not there', async () => {
    const check = await checkLinearHome(poll, { apiKey: 'k', findTeam: async () => team, findProject: async () => null })
    assert.equal(check.ok, false)
    assert.match(check.fix, /Dawn Maps/)
  })

  it('checks every team of a webhook project', async () => {
    const asked = []
    const check = await checkLinearHome(webhook, {
      apiKey: 'k',
      findTeam: async (key, teamKey) => {
        asked.push(teamKey)
        return { ...team, key: teamKey }
      },
      findProject: async () => null,
    })
    assert.equal(check.ok, true)
    assert.deepEqual(asked, ['WS'])
  })

  it('has nothing to check for a project with no Linear intake, or a desk with no key', async () => {
    assert.equal(await checkLinearHome({ id: 'x', intake: { kind: 'none' } }, { apiKey: 'k' }), null)
    assert.equal(await checkLinearHome(poll, { apiKey: '' }), null)
  })
})
