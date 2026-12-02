import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildClosedComment,
  buildDismissedComment,
  buildStartedComment,
  notifyRequester,
} from '../lib/outcome.mjs'

const KEY = 'lin_api_fake_key_for_tests'

function fakeFetch({ ok = true, status = 200, json = { data: { commentCreate: { success: true } } } } = {}) {
  const impl = async (url, options) => {
    impl.calls.push(JSON.parse(options.body))
    return { ok, status, json: async () => json }
  }
  impl.calls = []
  return impl
}

const session = (overrides = {}) => ({
  identifier: 'DT-7',
  issueId: 'uuid-7',
  projectId: 'dawn-maps',
  branch: 'ticket/dt-7',
  mode: 'worktree',
  ...overrides,
})

describe('outcome: the wording', () => {
  it('names the approver when one is known, and stays plain when not', () => {
    assert.match(buildStartedComment({ approverName: 'Leon' }), /Leon/)
    const anonymous = buildStartedComment({})
    assert.ok(anonymous.length > 0)
    assert.ok(!anonymous.includes('undefined'))
    assert.ok(!anonymous.includes('null'))
  })

  it('reports the commits and the branch it worked on', () => {
    const comment = buildClosedComment({
      commits: ['abc1234 Fix the tide chart', 'def5678 Add a test'],
      branch: 'ticket/dt-7',
      lastReport: 'Chart now reads forwards.',
      mode: 'worktree',
    })

    assert.match(comment, /ticket\/dt-7/)
    assert.match(comment, /abc1234 Fix the tide chart/)
    assert.match(comment, /def5678 Add a test/)
    assert.match(comment, /Chart now reads forwards\./)
  })

  it('says plainly when nothing was committed, and when the work was in place', () => {
    const comment = buildClosedComment({
      commits: [],
      branch: 'develop',
      lastReport: '',
      mode: 'in-place',
    })

    assert.match(comment, /No commits/i)
    assert.ok(!comment.includes('undefined'))
    assert.match(comment, /develop/)
  })

  it('cuts the report to 1500 characters', () => {
    const comment = buildClosedComment({
      commits: [],
      branch: 'main',
      lastReport: 'x'.repeat(5000),
      mode: 'worktree',
    })

    assert.ok(comment.includes('x'.repeat(1500)))
    assert.ok(!comment.includes('x'.repeat(1501)))
    assert.ok(comment.length < 2500)
  })
})

describe('outcome: telling the requester', () => {
  it('comments on the ticket the session came from', async () => {
    const fetchImpl = fakeFetch()
    const sent = await notifyRequester({
      apiKey: KEY,
      project: { id: 'dawn-maps', notifyRequester: true },
      session: session(),
      kind: 'started',
      details: { approverName: 'Leon' },
      fetchImpl,
    })

    assert.equal(sent, true)
    assert.equal(fetchImpl.calls.length, 1)
    assert.equal(fetchImpl.calls[0].variables.input.issueId, 'uuid-7')
    assert.match(fetchImpl.calls[0].variables.input.body, /Leon/)
  })

  it('posts the closing wording on close', async () => {
    const fetchImpl = fakeFetch()
    await notifyRequester({
      apiKey: KEY,
      project: { id: 'dawn-maps' },
      session: session(),
      kind: 'closed',
      details: { commits: ['abc1234 Done'], branch: 'ticket/dt-7', lastReport: 'All good.', mode: 'worktree' },
      fetchImpl,
    })

    assert.match(fetchImpl.calls[0].variables.input.body, /abc1234 Done/)
  })

  it('returns false and does not throw when Linear refuses', async () => {
    const logs = []
    const refusing = fakeFetch({ ok: false, status: 403, json: { errors: [{ message: 'no access' }] } })

    const sent = await notifyRequester({
      apiKey: KEY,
      project: { id: 'dawn-maps' },
      session: session(),
      kind: 'closed',
      details: { commits: [], branch: 'x', lastReport: '', mode: 'worktree' },
      fetchImpl: refusing,
      log: (line) => logs.push(line),
    })

    assert.equal(sent, false)
    assert.equal(logs.length, 1)
    assert.match(logs[0], /no access/)
  })

  it('says nothing for a session that did not come from a ticket', async () => {
    const fetchImpl = fakeFetch()
    const sent = await notifyRequester({
      apiKey: KEY,
      project: { id: 'dawn-maps' },
      session: session({ issueId: null, identifier: 'SLACK-3' }),
      kind: 'started',
      details: {},
      fetchImpl,
    })

    assert.equal(sent, false)
    assert.equal(fetchImpl.calls.length, 0)
  })

  it('says nothing when the project turned it off, or when there is no key', async () => {
    const off = fakeFetch()
    assert.equal(
      await notifyRequester({
        apiKey: KEY,
        project: { id: 'dawn-maps', notifyRequester: false },
        session: session(),
        kind: 'started',
        details: {},
        fetchImpl: off,
      }),
      false
    )

    const keyless = fakeFetch()
    assert.equal(
      await notifyRequester({
        apiKey: '',
        project: { id: 'dawn-maps' },
        session: session(),
        kind: 'started',
        details: {},
        fetchImpl: keyless,
      }),
      false
    )

    assert.equal(off.calls.length, 0)
    assert.equal(keyless.calls.length, 0)
  })

  it('comments by default when the project does not mention it', async () => {
    const fetchImpl = fakeFetch()
    assert.equal(
      await notifyRequester({
        apiKey: KEY,
        project: { id: 'dawn-maps' },
        session: session(),
        kind: 'started',
        details: {},
        fetchImpl,
      }),
      true
    )
  })

  it('does not claim the owner’s own commits as the session’s, in their own checkout', () => {
    // In-place commits are everything on the branch since the session started, and the owner
    // commits in that checkout too, so the list is worded as the range it really is.
    const inPlace = buildClosedComment({
      commits: ['abc1234 something'],
      branch: 'trunk',
      mode: 'in-place',
    })
    assert.match(inPlace, /since this session started/)
    const worktree = buildClosedComment({ commits: ['abc1234 something'], branch: 'ticket/ws-1', mode: 'worktree' })
    assert.match(worktree, /^Commits:$/m)
  })

  it('tells the requester plainly when their ticket was not picked up', async () => {
    // docs/design.md, lib/outcome.mjs: the ticket is the requester's only window, so a
    // dismissal has to reach it. Silence and a switched-off computer look the same.
    const comment = buildDismissedComment()
    assert.match(comment, /not picked up/)
    assert.equal(comment.includes('undefined'), false)

    const fetchImpl = fakeFetch()
    assert.equal(
      await notifyRequester({
        apiKey: KEY,
        project: { id: 'dawn-maps' },
        session: session(),
        kind: 'dismissed',
        details: {},
        fetchImpl,
      }),
      true
    )
    assert.equal(fetchImpl.calls.length, 1)
    assert.match(fetchImpl.calls[0].variables.input.body, /not picked up/)

    // A project that asked for silence stays silent about this too.
    const quiet = fakeFetch()
    assert.equal(
      await notifyRequester({
        apiKey: KEY,
        project: { id: 'dawn-maps', notifyRequester: false },
        session: session(),
        kind: 'dismissed',
        details: {},
        fetchImpl: quiet,
      }),
      false
    )
    assert.equal(quiet.calls.length, 0)
  })

  it('refuses an unknown kind instead of posting something empty', async () => {
    const fetchImpl = fakeFetch()
    const logs = []
    assert.equal(
      await notifyRequester({
        apiKey: KEY,
        project: { id: 'dawn-maps' },
        session: session(),
        kind: 'paused',
        details: {},
        fetchImpl,
        log: (line) => logs.push(line),
      }),
      false
    )
    assert.equal(fetchImpl.calls.length, 0)
    assert.equal(logs.length, 1)
  })
})
