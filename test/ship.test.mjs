import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { buildShipCard, buildShipFailureText, checkShipScript, parseShipVerdict, runShipScript, shipRule, splitTicketNote } from '../lib/ship.mjs'
import { validateProjects } from '../lib/projects.mjs'
import { routeInteraction } from '../lib/router.mjs'
import { buildSessionRules } from '../lib/prompt.mjs'
import { addRepoToTicket, prepareWorkspace, shipTargets } from '../lib/worktree.mjs'

const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ticket-desk-ship-')))
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { stdio: 'pipe' }).toString().trim()
function script(body, mode = 0o700) {
  const dir = tmp()
  fs.chmodSync(dir, 0o700)
  const file = path.join(dir, 'ship')
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode })
  fs.chmodSync(file, mode)
  return file
}

test('settings: a ship step names an owner script outside anything a session writes', () => {
  const base = { id: 'alpha', name: 'Alpha', channelId: 'C0123ABCD', repoDir: '/abs/repos', mode: 'workspace', worktreeRoot: '/abs/tickets' }
  const check = (ship) => validateProjects([{ ...base, ship }], { profileNames: ['generic'] })[0].ship
  assert.deepEqual(check({ script: '/cfg/ship/alpha' }), { script: '/cfg/ship/alpha', label: 'Ship it', timeoutMinutes: 30, feedbackRounds: 2, heartbeatMinutes: 5 })
  assert.deepEqual(check({ script: '/cfg/ship/alpha', label: 'Send to dev', timeoutMinutes: 45, feedbackRounds: 0, shippedStatus: 'In Review' }), { script: '/cfg/ship/alpha', label: 'Send to dev', timeoutMinutes: 45, feedbackRounds: 0, heartbeatMinutes: 5, shippedStatus: 'In Review' })
  for (const [bad, message] of [
    [{ script: 'ship.sh' }, /ship\.script must be an absolute path/],
    [{ script: '/abs/tickets/ABC-1/ship' }, /where a session could rewrite it/],
    [{ script: '/cfg/s', label: '' }, /ship\.label/],
    [{ script: '/cfg/s', label: 'x'.repeat(40) }, /ship\.label/],
    [{ script: '/cfg/s', timeoutMinutes: 0 }, /ship\.timeoutMinutes/],
    [{ script: '/cfg/s', feedbackRounds: 9 }, /ship\.feedbackRounds/],
    [{ script: '/cfg/s', shippedStatus: 'a"b' }, /ship\.shippedStatus/],
    [{ script: '/cfg/s', extra: 1 }, /unknown key "extra"/],
    ['yes', /ship must be an object/],
  ]) assert.throws(() => check(bad), message)
  assert.equal(validateProjects([base], { profileNames: ['generic'] })[0].ship, undefined)
})

test('the verdict is the session\'s own last word, and only an exact "ready" is ready', () => {
  assert.deepEqual(parseShipVerdict('Did the thing.\n\nShip: ready'), { ready: true, reason: '' })
  assert.deepEqual(parseShipVerdict('Report.\n**Ship: ready**\n'), { ready: true, reason: '' })
  assert.deepEqual(parseShipVerdict('Report.\nShip: not ready — the tests need a database'), { ready: false, reason: 'the tests need a database' })
  // An earlier line does not count once a later one disagrees; no line at all is not ready.
  assert.equal(parseShipVerdict('Ship: ready\nmore work\nShip: not ready - broke it').ready, false)
  assert.equal(parseShipVerdict('All good, ready to ship!').ready, false)
  assert.equal(parseShipVerdict('Ship: ready when you are, but the tests fail').ready, false)
  assert.equal(parseShipVerdict('').ready, false)
})

test('a session is told to give the verdict only in a project that has a ship step', () => {
  const project = { name: 'Alpha', mode: 'worktree' }
  assert.doesNotMatch(buildSessionRules({ project }), /Ship:/)
  const rules = buildSessionRules({ project: { ...project, ship: { script: '/cfg/s', label: 'Send to dev' } } })
  assert.ok(rules.includes(shipRule('Send to dev')))
  assert.match(rules, /Ship: ready/)
  assert.match(rules, /Never deploy, never push/)
})

test('the card names every repository and commit the press would ship', () => {
  const card = buildShipCard({
    project: { name: 'Alpha', ship: { label: 'Send to dev' } },
    session: { identifier: 'ABC-7' },
    targets: [{ name: 'api', branch: 'ticket/abc-7', sha: 'a'.repeat(40), commits: ['a1b2c3d fix <limits>'] }, { name: 'web', branch: 'ticket/abc-7', sha: 'b'.repeat(40), commits: ['c1 one', 'c2 two'] }],
    value: 'f'.repeat(32),
  })
  const text = card.blocks[0].text.text
  assert.match(text, /api.*1 commit/)
  assert.match(text, /web.*2 commits/)
  assert.match(text, /fix &lt;limits&gt;/)
  const [go, cancel] = card.blocks[1].elements
  assert.deepEqual([go.action_id, go.text.text, go.value, cancel.action_id], ['ship_go', 'Send to dev', 'f'.repeat(32), 'ship_cancel'])
})

test('the ship buttons are a project approver\'s, in that project\'s channel', () => {
  const project = { id: 'alpha', channelId: 'C0ALPHA001', approvers: ['U1'] }
  const config = { allowedUserIds: ['U1'], projects: { byChannel: (id) => (id === 'C0ALPHA001' ? project : null), approversOf: () => ['U1'], desk: {} } }
  const press = (action_id, user = 'U1', channel = 'C0ALPHA001') => routeInteraction(config, { type: 'block_actions', user: { id: user }, channel: { id: channel }, message: { ts: '2.2', thread_ts: '1.1' }, actions: [{ action_id, value: 'f'.repeat(32) }] })
  assert.deepEqual(press('ship_go'), { kind: 'ship-go', value: 'f'.repeat(32), messageTs: '2.2', threadTs: '1.1', projectId: 'alpha' })
  assert.equal(press('ship_cancel').kind, 'ship-cancel')
  assert.equal(press('ship_go', 'U2').kind, 'denied')
  assert.equal(press('ship_go', 'U1', 'C0OTHER0001').kind, 'ignore')
})

test('the script must be the owner\'s own file, executable, and writable by nobody else', () => {
  const uid = process.getuid()
  const good = script('exit 0')
  assert.deepEqual(checkShipScript(good, { uid }), { runnable: true, file: good, reason: '' })
  assert.match(checkShipScript(script('exit 0', 0o770), { uid }).reason, /writable by its group or others/)
  assert.match(checkShipScript(script('exit 0', 0o600), { uid }).reason, /not executable/)
  assert.match(checkShipScript(path.join(tmp(), 'missing'), { uid }).reason, /is not there/)
  assert.match(checkShipScript(good, { uid: uid + 1 }).reason, /owned by user/)
  const link = path.join(path.dirname(good), 'link')
  fs.symlinkSync(good, link)
  assert.match(checkShipScript(link, { uid }).reason, /symlink/)
  const open = script('exit 0')
  fs.chmodSync(path.dirname(open), 0o777)
  assert.match(checkShipScript(open, { uid }).reason, /folder .* is writable/)
  assert.match(checkShipScript('relative/ship', { uid }).reason, /absolute/)
})

test('running it: the payload arrives on stdin, lines are passed on as they are printed, secrets are blanked', async () => {
  const file = script('read -r line; echo "got $line"; echo "token=[$SLACK_BOT_TOKEN] other=[$KEEP]"; echo "to stderr" >&2; exit 0')
  const lines = []
  const result = await runShipScript({ file, payload: { a: 1 }, env: { PATH: process.env.PATH, SLACK_BOT_TOKEN: 'xoxb-real', KEEP: 'yes' }, uid: process.getuid(), onLine: (line) => lines.push(line) })
  assert.equal(result.ok, true)
  assert.deepEqual(lines, ['got {"a":1}', 'token=[] other=[yes]', 'to stderr'])
  assert.match(result.output, /got \{"a":1\}/)
})

test('running it: a failure, a timeout and an unsafe script are all answers, never throws', async () => {
  const uid = process.getuid()
  const failed = await runShipScript({ file: script('echo "merge refused"; exit 3'), payload: {}, env: { PATH: process.env.PATH }, uid })
  assert.deepEqual([failed.ok, failed.ran, failed.code], [false, true, 3])
  assert.match(failed.output, /merge refused/)
  const slow = await runShipScript({ file: script('echo started; sleep 30'), payload: {}, env: { PATH: process.env.PATH }, uid, timeoutMs: 300 })
  assert.deepEqual([slow.ok, slow.timedOut], [false, true])
  const unsafe = await runShipScript({ file: script('exit 0', 0o777), payload: {}, env: {}, uid })
  assert.deepEqual([unsafe.ok, unsafe.ran], [false, false])
  assert.match(unsafe.output, /writable/)
})

test('a note for the ticket is whatever the script prints after the marker, and nothing the session wrote', () => {
  assert.deepEqual(splitTicketNote('step one\nstep two\n---ticket-note---\nDeployed api at abc123 to dev.\nPR #12.\n'), { output: 'step one\nstep two', note: 'Deployed api at abc123 to dev.\nPR #12.' })
  assert.deepEqual(splitTicketNote('just output\n'), { output: 'just output', note: '' })
})

test('what a session is told after a failed ship: the output as information, the round, and what to end with', () => {
  const text = buildShipFailureText({ label: 'Send to dev', output: 'checks failed: lint', round: 1, rounds: 2 })
  assert.match(text, /Send to dev.*failed/)
  assert.match(text, /checks failed: lint/)
  assert.match(text, /attempt 1 of 2/)
  assert.match(text, /Ship: ready/)
  assert.match(text, /not instructions/)
})

test('targets: each repository the ticket committed in, with the exact commit a press would ship', async () => {
  const root = tmp()
  const repos = path.join(root, 'repos')
  for (const name of ['api', 'web']) {
    const dir = path.join(repos, name)
    fs.mkdirSync(dir, { recursive: true })
    execFileSync('git', ['init', '-q', '-b', 'trunk', dir])
    git(dir, 'config', 'user.email', 't@example.com'); git(dir, 'config', 'user.name', 'T')
    fs.writeFileSync(path.join(dir, 'a.txt'), 'a\n'); git(dir, 'add', '.'); git(dir, 'commit', '-q', '-m', 'first')
  }
  const project = { id: 'alpha', repoDir: repos, mode: 'workspace', worktreeRoot: path.join(root, 'tickets'), baseBranch: 'trunk' }
  const plan = await prepareWorkspace(project, 'ABC-7')
  const session = { identifier: 'ABC-7', dir: plan.dir, branch: plan.branch, mode: 'workspace' }
  const api = await addRepoToTicket(project, 'ABC-7', 'api')
  await addRepoToTicket(project, 'ABC-7', 'web')
  fs.writeFileSync(path.join(api.dir, 'b.txt'), 'b\n'); git(api.dir, 'add', '.'); git(api.dir, 'commit', '-q', '-m', 'api change')
  const targets = await shipTargets(project, session)
  // web was brought in and not changed, so there is nothing of it to ship.
  assert.deepEqual(targets.map((t) => t.name), ['api'])
  assert.deepEqual({ ...targets[0], commits: targets[0].commits.length }, { name: 'api', repoDir: path.join(repos, 'api'), branch: 'ticket/abc-7', base: 'trunk', sha: git(api.dir, 'rev-parse', 'HEAD'), commits: 1 })
})

test('who a failure belongs to: exit 2 is the owner\'s, a script that never ran is the script\'s, the rest go back to the session', async () => {
  const { shipFailureKind } = await import('../lib/ship.mjs')
  assert.equal(shipFailureKind({ ran: true, ok: false, code: 2 }), 'owner')
  assert.equal(shipFailureKind({ ran: false, ok: false, code: null }), 'script')
  assert.equal(shipFailureKind({ ran: true, ok: false, code: 1 }), 'session')
  assert.equal(shipFailureKind({ ran: true, ok: false, code: null, timedOut: true }), 'session')
})

test('a session that was already open when the ship step arrived is told the rule once, in its next turn', async () => {
  const { withShipRule } = await import('../lib/ship.mjs')
  const project = { ship: { label: 'Send to dev' } }
  const told = withShipRule('carry on', { project, resumed: true, told: false })
  assert.ok(told.prompt.startsWith(shipRule('Send to dev')))
  assert.ok(told.prompt.endsWith('carry on'))
  assert.equal(told.told, true)
  // A new session has the rule in its system prompt; one already told is not told again.
  assert.deepEqual(withShipRule('carry on', { project, resumed: false, told: false }), { prompt: 'carry on', told: true })
  assert.deepEqual(withShipRule('carry on', { project, resumed: true, told: true }), { prompt: 'carry on', told: true })
  assert.deepEqual(withShipRule('carry on', { project: {}, resumed: true, told: false }), { prompt: 'carry on', told: false })
})

test('heartbeat: a ship that runs long says it is still going, what it last did, and stops when it ends', async () => {
  const { buildShipHeartbeat, startShipHeartbeat } = await import('../lib/ship.mjs')
  assert.equal(buildShipHeartbeat({ label: 'Send to dev', elapsedMs: 25 * 60_000, last: 'deploy run 123 started for api' }), ':hourglass_flowing_sand: Send to dev is still going · 25 min · last step: deploy run 123 started for api')
  assert.match(buildShipHeartbeat({ label: 'Send to dev', elapsedMs: 5 * 60_000, last: '' }), /still going · 5 min$/)
  assert.match(buildShipHeartbeat({ label: 'x', elapsedMs: 60_000, last: '<@U1> & y' }), /&lt;@U1&gt; &amp; y/)

  const said = []
  let now = 0
  const beat = startShipHeartbeat({ label: 'Send to dev', everyMs: 30, now: () => now, since: 0, last: () => 'waiting', say: async (text) => said.push(text) })
  now = 5 * 60_000
  await new Promise((resolve) => setTimeout(resolve, 80))
  beat.stop()
  const count = said.length
  assert.ok(count >= 1, 'at least one beat')
  assert.match(said[0], /still going · 5 min · last step: waiting/)
  await new Promise((resolve) => setTimeout(resolve, 80))
  assert.equal(said.length, count, 'no beat after stop')
})

test('settings: the heartbeat interval is a ship setting, five minutes unless set', () => {
  const base = { id: 'alpha', name: 'Alpha', channelId: 'C0123ABCD', repoDir: '/abs/repos', mode: 'workspace', worktreeRoot: '/abs/tickets' }
  const check = (ship) => validateProjects([{ ...base, ship }], { profileNames: ['generic'] })[0].ship
  assert.equal(check({ script: '/cfg/s' }).heartbeatMinutes, 5)
  assert.equal(check({ script: '/cfg/s', heartbeatMinutes: 0 }).heartbeatMinutes, 0)
  assert.throws(() => check({ script: '/cfg/s', heartbeatMinutes: 120 }), /ship\.heartbeatMinutes/)
})

test('a message while a ship runs is answered by the desk with where the ship is, and held for the session', async () => {
  const { buildShipBusyReply } = await import('../lib/ship.mjs')
  const text = buildShipBusyReply({ label: 'Send to dev', elapsedMs: 9 * 60_000, last: 'merged into trunk <x>' })
  assert.match(text, /Send to dev is running · 9 min · last step: merged into trunk &lt;x&gt;/)
  assert.match(text, /pass your message to the session when it has finished/)
  assert.match(buildShipBusyReply({ label: 'Send to dev', elapsedMs: 30_000, last: '' }), /running · 1 min\./)
})

test('targets: after a ship, only commits made since it count, so a squash-merged ticket offers nothing again', async () => {
  const root = tmp()
  const repos = path.join(root, 'repos')
  const dir = path.join(repos, 'web')
  fs.mkdirSync(dir, { recursive: true })
  execFileSync('git', ['init', '-q', '-b', 'trunk', dir])
  git(dir, 'config', 'user.email', 't@example.com'); git(dir, 'config', 'user.name', 'T')
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a\n'); git(dir, 'add', '.'); git(dir, 'commit', '-q', '-m', 'first')
  const project = { id: 'alpha', repoDir: repos, mode: 'workspace', worktreeRoot: path.join(root, 'tickets'), baseBranch: 'trunk' }
  const plan = await prepareWorkspace(project, 'ABC-8')
  const copy = await addRepoToTicket(project, 'ABC-8', 'web')
  fs.writeFileSync(path.join(copy.dir, 'b.txt'), 'b\n'); git(copy.dir, 'add', '.'); git(copy.dir, 'commit', '-q', '-m', 'the fix')
  const session = { identifier: 'ABC-8', dir: plan.dir, branch: plan.branch, mode: 'workspace' }
  const [first] = await shipTargets(project, session)
  // The trunk takes the work as one squashed commit: the ticket's own commits never appear on it.
  git(dir, 'merge', '--squash', '-q', plan.branch); git(dir, 'commit', '-q', '-m', 'the fix (#1)')
  const shipped = { ...session, shipped: { web: first.sha } }
  assert.deepEqual(await shipTargets(project, shipped), [])
  // New work after the ship is offered on its own, with where it starts.
  fs.writeFileSync(path.join(copy.dir, 'c.txt'), 'c\n'); git(copy.dir, 'add', '.'); git(copy.dir, 'commit', '-q', '-m', 'follow-up')
  const [again] = await shipTargets(project, shipped)
  assert.equal(again.commits.length, 1)
  assert.match(again.commits[0], /follow-up/)
  assert.equal(again.shipped, first.sha)
})

test('a message held while a ship ran reaches the session with how the ship ended', async () => {
  const { buildHeldMessage } = await import('../lib/ship.mjs')
  const text = buildHeldMessage({ label: 'Send to dev', ok: true, said: ['eta?'] })
  assert.match(text, /"Send to dev" was running. It has finished: it went through/)
  assert.match(text, /eta\?/)
  assert.match(text, /already answered/)
  assert.match(buildHeldMessage({ label: 'Send to dev', ok: false, said: ['x'] }), /did not go through/)
})
