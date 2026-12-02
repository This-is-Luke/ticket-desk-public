import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { loadConfig } from '../lib/config.mjs'
import { routeInteraction } from '../lib/router.mjs'
import {
  buildDevDeployedCard,
  buildFailureCard,
  buildProdDeployedCard,
  buildPromoteCommand,
  isValidSha,
} from '../lib/release.mjs'

const SHA = 'a'.repeat(40)
const PREV = 'b'.repeat(40)
const config = loadConfig({
  SLACK_APP_TOKEN: 'xapp-1-test',
  SLACK_BOT_TOKEN: 'xoxb-test',
  SLACK_CHANNEL_ID: 'C0TICKETS',
  SLACK_ALLOWED_USER_IDS: 'ULEON',
  TICKET_REPO_DIR: '/repo',
  TICKET_WORKTREE_ROOT: '/worktrees',
  // Configuration: the legacy variables describe the one project only when no projects file
  // exists, so this test names a path that is not there.
  TICKET_PROJECTS_FILE: path.join(import.meta.dirname, 'no-such-projects.json'),
})

const press = (userId, actionId, value) => ({
  type: 'block_actions',
  user: { id: userId },
  channel: { id: 'C0TICKETS' },
  message: { ts: '222.333' },
  actions: [{ action_id: actionId, value }],
})

describe('release desk: promoting to prod from Slack', () => {
  it('lets only Leon promote or roll back, and only an exact commit', () => {
    // lib/router.mjs: every non-ignore result now names its project.
    assert.deepEqual(routeInteraction(config, press('ULEON', 'deploy_promote', SHA)), {
      kind: 'promote',
      sha: SHA,
      rollback: false,
      threadTs: '222.333',
      projectId: 'default',
    })
    assert.deepEqual(routeInteraction(config, press('ULEON', 'deploy_rollback', PREV)), {
      kind: 'promote',
      sha: PREV,
      rollback: true,
      threadTs: '222.333',
      projectId: 'default',
    })
    assert.equal(routeInteraction(config, press('UMUM', 'deploy_promote', SHA)).kind, 'denied')
    for (const bad of ['main', 'abc123', `${SHA} --ref evil`, `${'a'.repeat(39)}Z`, '']) {
      assert.equal(routeInteraction(config, press('ULEON', 'deploy_promote', bad)).kind, 'ignore', bad)
    }
  })

  it('accepts only full lowercase commit ids', () => {
    assert.equal(isValidSha(SHA), true)
    assert.equal(isValidSha('A'.repeat(40)), false)
    assert.equal(isValidSha('a'.repeat(7)), false)
    assert.equal(isValidSha(undefined), false)
  })

  it('starts the prod workflow on main with the commit pinned, never through a shell', () => {
    const { file, args } = buildPromoteCommand({ sha: SHA, rollback: false, threadTs: '222.333' })
    assert.equal(file, 'gh')
    assert.deepEqual(args, [
      'workflow',
      'run',
      'deploy-prod.yml',
      '--ref',
      'main',
      '-f',
      `sha=${SHA}`,
      '-f',
      'rollback=false',
      '-f',
      'slack_thread_ts=222.333',
    ])
    assert.ok(buildPromoteCommand({ sha: PREV, rollback: true, threadTs: '1.2' }).args.includes('rollback=true'))
    assert.throws(() => buildPromoteCommand({ sha: 'main', rollback: false, threadTs: '1.2' }), /commit/)
    assert.throws(() => buildPromoteCommand({ sha: SHA, rollback: false, threadTs: '1.2; rm' }), /thread/)
  })
})

describe('release desk: the cards CI posts', () => {
  it('offers a Promote button, with a confirmation, pinned to the deployed commit', () => {
    const card = buildDevDeployedCard({
      sha: SHA,
      subject: 'fix <!channel> the footer',
      runUrl: 'https://github.com/example-org/windowshop/actions/runs/1',
      siteUrl: 'https://dlpp5m44z2e6a.cloudfront.net',
    })
    const button = card.blocks.find((b) => b.type === 'actions').elements[0]
    assert.equal(button.action_id, 'deploy_promote')
    assert.equal(button.value, SHA)
    assert.ok(button.confirm, 'a prod deploy must ask "are you sure"')
    assert.equal(JSON.stringify(card).includes('<!channel>'), false)
    assert.ok(card.text.includes(SHA.slice(0, 7)))
  })

  it('offers a Roll back button to the commit prod was on before', () => {
    const card = buildProdDeployedCard({ sha: SHA, previousSha: PREV, runUrl: 'https://x', siteUrl: 'https://windowshop.co.za' })
    const button = card.blocks.find((b) => b.type === 'actions').elements[0]
    assert.equal(button.action_id, 'deploy_rollback')
    assert.equal(button.value, PREV)
    assert.ok(button.confirm)
  })

  it('offers no rollback when there is nothing known to roll back to', () => {
    for (const previousSha of ['', SHA, 'unknown']) {
      const card = buildProdDeployedCard({ sha: SHA, previousSha, runUrl: 'https://x', siteUrl: 'https://y' })
      assert.equal(card.blocks.some((b) => b.type === 'actions'), false)
    }
  })

  it('says plainly when a deploy failed, with no buttons', () => {
    const card = buildFailureCard({ stage: 'prod', sha: SHA, runUrl: 'https://x' })
    assert.match(card.text, /failed/i)
    assert.equal(card.blocks.some((b) => b.type === 'actions'), false)
  })
})
