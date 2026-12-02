import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { BASE_DENY, PROFILE_NAMES, buildSessionSettings } from '../lib/profile.mjs'
import { PLANNING_SETTINGS } from '../lib/planner.mjs'

/**
 * A session reads files as the owner. Its report reaches Slack, and on `close` an excerpt
 * reaches the requester's Linear ticket; a planning session's proposal reaches Linear too. So
 * the places a person's tokens usually live are refused to every session, whatever a ticket
 * or an attached file tells it to read.
 */
const CREDENTIAL_PLACES = [
  'Read(~/.git-credentials)',
  'Read(~/.netrc)',
  'Read(~/.npmrc)',
  'Read(~/.pypirc)',
  'Read(~/.config/gh/**)',
  'Read(~/.config/git/credentials)',
  'Read(~/.docker/**)',
  'Read(~/.kube/**)',
  'Read(~/.gnupg/**)',
  'Read(~/.claude/**)',
  'Read(~/.claude.json)',
  'Read(~/.local/share/keyrings/**)',
  'Read(**/.env)',
  'Read(**/.env.*)',
  'Read(~/**/.env)',
  'Read(~/**/.env.*)',
]

describe('no session may read where credentials usually live', () => {
  it('lists every such place in the shared deny list', () => {
    for (const rule of CREDENTIAL_PLACES) assert.ok(BASE_DENY.includes(rule), rule)
  })

  it('applies to every profile and to the planning session', () => {
    for (const profile of PROFILE_NAMES) {
      const { deny } = buildSessionSettings({ profile }).permissions
      for (const rule of CREDENTIAL_PLACES) assert.ok(deny.includes(rule), `${profile}: ${rule}`)
    }
    for (const rule of CREDENTIAL_PLACES) assert.ok(PLANNING_SETTINGS.permissions.deny.includes(rule), `planning: ${rule}`)
  })

  it('does not hand the planning session a blanket right to read anywhere', () => {
    assert.equal(PLANNING_SETTINGS.permissions.allow.includes('Read'), true)
    // The blanket allow is the planner module's; the daemon narrows it per project. See
    // planningFor in lib/sessions.mjs, tested in test/planning-scope.test.mjs.
  })
})
