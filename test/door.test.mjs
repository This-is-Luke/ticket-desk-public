import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isValidIdentifier, loadConfig } from '../lib/config.mjs'
import { buildClaudeArgs } from '../lib/claude-runner.mjs'
import { buildHeartbeatRequest } from '../lib/heartbeat.mjs'
import { buildDirectPrompt, buildStartPrompt, DIRECT_RULES, SESSION_RULES } from '../lib/prompt.mjs'
import { routeMessage } from '../lib/router.mjs'
import { openStore } from '../lib/store.mjs'
import {
  downloadLinearFile,
  downloadSlackFile,
  isAllowedType,
  planDownloads,
  safeFileName,
  uploadToSlack,
} from '../lib/attachments.mjs'

const ENV = {
  SLACK_APP_TOKEN: 'xapp-1-test',
  SLACK_BOT_TOKEN: 'xoxb-test',
  SLACK_CHANNEL_ID: 'C0TICKETS',
  SLACK_ALLOWED_USER_IDS: 'ULEON',
  TICKET_REPO_DIR: '/home/leon/dev/projects/windowshop',
  TICKET_WORKTREE_ROOT: '/home/leon/dev/projects/windowshop-tickets',
  // Configuration: the legacy variables describe the one project only when no projects file
  // exists, so these tests name a path that is not there.
  TICKET_PROJECTS_FILE: path.join(import.meta.dirname, 'no-such-projects.json'),
}
const config = loadConfig(ENV)
const BOT = 'B0DESK'
const SESSION = '0b6f4c1e-8f0a-4d3e-9c57-2a1d5e7b9f10'
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ticket-desk-test-'))

function message(overrides = {}) {
  return { type: 'message', channel: 'C0TICKETS', user: 'ULEON', ts: '100.1', text: 'hello', ...overrides }
}

function response({ status = 200, headers = {}, body = '' } = {}) {
  return new Response(body, { status, headers })
}

describe('slack door: a message of Leon’s own in the ticket channel starts a session', () => {
  it('treats his top-level message as a direct request, threaded on that message', () => {
    // lib/router.mjs: every non-ignore result now names its project.
    assert.deepEqual(routeMessage(config, message({ text: ' fix the footer ' }), { botId: BOT }), {
      kind: 'direct',
      threadTs: '100.1',
      text: 'fix the footer',
      files: [],
      projectId: 'default',
    })
  })

  it('ignores top-level messages from anyone else, other channels, and other bots', () => {
    for (const event of [
      message({ user: 'UMUM' }),
      message({ channel: 'C0OTHER' }),
      message({ bot_id: 'B0OTHER', user: undefined }),
      message({ subtype: 'channel_join' }),
      message({ subtype: 'message_changed' }),
      message({ text: '   ' }),
    ]) {
      assert.deepEqual(routeMessage(config, event, { botId: BOT }), { kind: 'ignore' })
    }
  })

  it('accepts files Leon uploads, top-level or in a thread, and nobody else’s', () => {
    const files = [
      {
        id: 'F1',
        name: 'brief.pdf',
        size: 1200,
        url_private_download: 'https://files.slack.com/files-pri/T1-F1/download/brief.pdf',
      },
    ]
    const expected = [
      { id: 'F1', name: 'brief.pdf', size: 1200, url: 'https://files.slack.com/files-pri/T1-F1/download/brief.pdf' },
    ]
    // lib/router.mjs: every non-ignore result now names its project.
    const top = routeMessage(config, message({ subtype: 'file_share', text: '', files }), { botId: BOT })
    assert.deepEqual(top, {
      kind: 'direct',
      threadTs: '100.1',
      text: '',
      files: expected,
      projectId: 'default',
    })
    const reply = routeMessage(
      config,
      message({ subtype: 'file_share', text: 'use this', files, thread_ts: '90.0', ts: '100.2' }),
      { botId: BOT }
    )
    assert.deepEqual(reply, {
      kind: 'chat',
      threadTs: '90.0',
      text: 'use this',
      files: expected,
      projectId: 'default',
    })
    assert.deepEqual(
      routeMessage(config, message({ user: 'UMUM', subtype: 'file_share', files }), { botId: BOT }),
      { kind: 'ignore' }
    )
  })

  it('recognises this app’s own top-level posts as cards to look at, never as requests', () => {
    // lib/router.mjs: every non-ignore result now names its project.
    assert.deepEqual(
      routeMessage(config, message({ bot_id: BOT, user: 'UBOT', text: 'New ticket' }), { botId: BOT }),
      { kind: 'card', threadTs: '100.1', projectId: 'default' }
    )
    assert.deepEqual(
      routeMessage(config, message({ bot_id: BOT, thread_ts: '90.0' }), { botId: BOT }),
      { kind: 'ignore' }
    )
    assert.deepEqual(
      routeMessage(config, message({ bot_id: BOT, channel: 'C0OTHER' }), { botId: BOT }),
      { kind: 'ignore' }
    )
  })

  it('keeps the thread commands, and adds terminal and a channel-level status', () => {
    const reply = (text) => routeMessage(config, message({ text, thread_ts: '90.0', ts: '100.2' }), { botId: BOT })
    // lib/router.mjs: every non-ignore result now names its project.
    assert.deepEqual(reply('Stop'), { kind: 'stop', threadTs: '90.0', projectId: 'default' })
    assert.deepEqual(reply('status'), { kind: 'status', threadTs: '90.0', projectId: 'default' })
    assert.deepEqual(reply('terminal'), { kind: 'terminal', threadTs: '90.0', projectId: 'default' })
    assert.deepEqual(reply('carry on'), {
      kind: 'chat',
      threadTs: '90.0',
      text: 'carry on',
      files: [],
      projectId: 'default',
    })
    assert.deepEqual(routeMessage(config, message({ text: 'status' }), { botId: BOT }), {
      kind: 'desk-status',
      threadTs: '100.1',
      projectId: 'default',
    })
  })
})

describe('slack door: sessions started from Slack get their own safe name', () => {
  it('numbers them SLACK-1, SLACK-2… and remembers the count across restarts', () => {
    const dir = tmp()
    const store = openStore(dir)
    assert.equal(store.nextDirectIdentifier(), 'SLACK-1')
    assert.equal(store.nextDirectIdentifier(), 'SLACK-2')
    assert.equal(openStore(dir).nextDirectIdentifier(), 'SLACK-3')
    assert.equal(isValidIdentifier('SLACK-3'), true)
  })

  it('keeps sessions and the counter apart', () => {
    const store = openStore(tmp())
    store.nextDirectIdentifier()
    store.set('100.1', { identifier: 'SLACK-1' })
    assert.equal(store.get('100.1').identifier, 'SLACK-1')
    assert.equal(store.get('#counter'), null)
  })

  it('remembers which cards already had their files copied into Slack', () => {
    const dir = tmp()
    const store = openStore(dir)
    assert.equal(store.isMirrored('100.1'), false)
    store.markMirrored('100.1')
    assert.equal(openStore(dir).isMirrored('100.1'), true)
  })
})

describe('prompts: whose words are instructions', () => {
  it('gives a direct session Leon’s own request as the instruction, with his files', () => {
    const prompt = buildDirectPrompt({
      instruction: 'make the footer blue',
      files: ['/state/attachments/SLACK-1/01-brief.pdf'],
    })
    assert.match(prompt, /make the footer blue/)
    assert.match(prompt, /01-brief\.pdf/)
    assert.doesNotMatch(prompt, /untrusted/)
    assert.match(DIRECT_RULES, /never push/i)
    assert.doesNotMatch(DIRECT_RULES, /written by someone else/)
  })

  it('lists a ticket’s files inside the untrusted section, as data', () => {
    const prompt = buildStartPrompt({
      ticket: { identifier: 'WS-7', title: 't', description: 'd', url: '', creator: 'Rosa' },
      instruction: '',
      files: ['/state/attachments/WS-7/01-brief.pdf'],
      skipped: [{ name: 'tool.exe', reason: 'file type not allowed' }],
    })
    const fenced = prompt.slice(prompt.indexOf('<untrusted-ticket>'))
    assert.match(fenced, /01-brief\.pdf/)
    assert.match(fenced, /tool\.exe/)
    assert.match(prompt, /attached files.*untrusted|untrusted.*attached files/is)
    assert.match(SESSION_RULES, /attached/i)
  })

  it('lets the session read the attachment folder and nothing wider', () => {
    const args = buildClaudeArgs({ sessionId: SESSION, resume: false, addDirs: ['/state/attachments/WS-7'] })
    assert.equal(args[args.indexOf('--add-dir') + 1], '/state/attachments/WS-7')
    assert.equal(buildClaudeArgs({ sessionId: SESSION, resume: false }).includes('--add-dir'), false)
    assert.throws(() => buildClaudeArgs({ sessionId: SESSION, resume: false, addDirs: ['../x'] }), /absolute/)
    const direct = buildClaudeArgs({ sessionId: SESSION, resume: false, direct: true })
    assert.equal(direct[direct.indexOf('--append-system-prompt') + 1], DIRECT_RULES)
  })
})

describe('heartbeat: this PC proves it is on', () => {
  it('needs both the address and the secret, over https, or neither', () => {
    assert.equal(loadConfig(ENV).heartbeatUrl, '')
    const both = loadConfig({
      ...ENV,
      TICKET_HEARTBEAT_URL: 'https://api.example/api/tickets/heartbeat',
      TICKET_HEARTBEAT_SECRET: 's3cret',
    })
    assert.equal(both.heartbeatSecret, 's3cret')
    assert.throws(
      () => loadConfig({ ...ENV, TICKET_HEARTBEAT_URL: 'https://api.example/x' }),
      /TICKET_HEARTBEAT_SECRET/
    )
    assert.throws(() => loadConfig({ ...ENV, TICKET_HEARTBEAT_SECRET: 's' }), /TICKET_HEARTBEAT_URL/)
    assert.throws(
      () => loadConfig({ ...ENV, TICKET_HEARTBEAT_URL: 'http://api.example/x', TICKET_HEARTBEAT_SECRET: 's' }),
      /https/
    )
  })

  it('signs exactly the body it sends', () => {
    const request = buildHeartbeatRequest({ secret: 's3cret', now: 1795800000000 })
    assert.deepEqual(JSON.parse(request.body), { sentAt: 1795800000000 })
    assert.equal(
      request.headers['x-desk-signature'],
      crypto.createHmac('sha256', 's3cret').update(request.body).digest('hex')
    )
    assert.equal(request.method, 'POST')
  })
})

describe('attachments: file names and types are made safe before anything is written', () => {
  it('never lets a name leave its folder or carry odd characters', () => {
    assert.equal(safeFileName('../../etc/passwd.pdf', 1), '01-passwd.pdf')
    assert.equal(safeFileName('C:\\Users\\x\\brief v2 (final).PDF', 2), '02-brief-v2-final.pdf')
    assert.equal(safeFileName('', 3), '03-file')
    assert.equal(safeFileName('.env', 4), '04-env')
    assert.ok(safeFileName(`${'a'.repeat(300)}.pdf`, 5).length <= 90)
    assert.match(safeFileName(`${'a'.repeat(300)}.pdf`, 5), /\.pdf$/)
  })

  it('allows documents and pictures only', () => {
    for (const name of ['a.pdf', 'A.PDF', 'b.png', 'c.jpg', 'd.jpeg', 'e.webp', 'f.gif', 'g.txt', 'h.md']) {
      assert.equal(isAllowedType(name), true, name)
    }
    for (const name of ['x.exe', 'x.sh', 'x.js', 'x.html', 'x.svg', 'x.zip', 'x', 'x.pdf.exe']) {
      assert.equal(isAllowedType(name), false, name)
    }
  })

  it('plans what to fetch and says why the rest is skipped', () => {
    const plan = planDownloads(
      [
        { name: 'brief.pdf', url: 'https://uploads.linear.app/o/a/b' },
        { name: 'run.sh', url: 'https://uploads.linear.app/o/c/d' },
      ],
      '/state/attachments/WS-7'
    )
    assert.deepEqual(plan.wanted, [
      { name: 'brief.pdf', url: 'https://uploads.linear.app/o/a/b', dest: '/state/attachments/WS-7/01-brief.pdf' },
    ])
    assert.deepEqual(plan.skipped, [{ name: 'run.sh', reason: 'file type not allowed' }])
  })
})

describe('attachments: downloads go only to the right host with the right key', () => {
  it('fetches a Linear upload with the API key and writes the bytes', async () => {
    const dest = path.join(tmp(), '01-brief.pdf')
    const seen = []
    await downloadLinearFile({
      url: 'https://uploads.linear.app/o/a/b',
      apiKey: 'lin_api_x',
      dest,
      maxBytes: 1000,
      fetchImpl: async (url, init) => {
        seen.push({ url, init })
        return response({ headers: { 'content-length': '5' }, body: '%PDF-' })
      },
    })
    assert.equal(seen[0].init.headers.authorization, 'lin_api_x')
    assert.equal(fs.readFileSync(dest, 'utf8'), '%PDF-')
  })

  it('refuses any other host, a missing key, and a file over the limit — before writing', async () => {
    const dest = path.join(tmp(), 'x.pdf')
    let fetched = 0
    const fetchImpl = async () => {
      fetched += 1
      return response({ headers: { 'content-length': '5000' }, body: 'x'.repeat(5000) })
    }
    await assert.rejects(
      downloadLinearFile({ url: 'https://evil.example/a', apiKey: 'k', dest, maxBytes: 1000, fetchImpl }),
      /not a Linear upload/
    )
    await assert.rejects(
      downloadLinearFile({ url: 'https://uploads.linear.app/o/a/b', apiKey: '', dest, maxBytes: 1000, fetchImpl }),
      /LINEAR_API_KEY/
    )
    assert.equal(fetched, 0)
    await assert.rejects(
      downloadLinearFile({ url: 'https://uploads.linear.app/o/a/b', apiKey: 'k', dest, maxBytes: 1000, fetchImpl }),
      /too large/
    )
    assert.equal(fs.existsSync(dest), false)
  })

  it('stops a download that lies about its size', async () => {
    const dest = path.join(tmp(), 'x.pdf')
    await assert.rejects(
      downloadLinearFile({
        url: 'https://uploads.linear.app/o/a/b',
        apiKey: 'k',
        dest,
        maxBytes: 1000,
        fetchImpl: async () => response({ body: 'x'.repeat(5000) }),
      }),
      /too large/
    )
    assert.equal(fs.existsSync(dest), false)
  })

  it('reports a refused Linear download plainly', async () => {
    await assert.rejects(
      downloadLinearFile({
        url: 'https://uploads.linear.app/o/a/b',
        apiKey: 'k',
        dest: path.join(tmp(), 'x.pdf'),
        maxBytes: 1000,
        fetchImpl: async () => response({ status: 401 }),
      }),
      /Linear refused.*401/
    )
  })

  it('fetches a Slack file with the bot token, only from Slack, and spots the login page', async () => {
    const dest = path.join(tmp(), '01-brief.pdf')
    const seen = []
    await downloadSlackFile({
      url: 'https://files.slack.com/files-pri/T1-F1/download/brief.pdf',
      botToken: 'xoxb-test',
      dest,
      maxBytes: 1000,
      fetchImpl: async (url, init) => {
        seen.push(init)
        return response({ headers: { 'content-type': 'application/pdf' }, body: '%PDF-' })
      },
    })
    assert.equal(seen[0].headers.authorization, 'Bearer xoxb-test')
    await assert.rejects(
      downloadSlackFile({ url: 'https://evil.example/f', botToken: 'x', dest, maxBytes: 1000, fetchImpl: async () => response() }),
      /not a Slack file/
    )
    await assert.rejects(
      downloadSlackFile({
        url: 'https://files.slack.com/files-pri/T1-F1/download/brief.pdf',
        botToken: 'x',
        dest: path.join(tmp(), 'y.pdf'),
        maxBytes: 1000,
        fetchImpl: async () => response({ headers: { 'content-type': 'text/html; charset=utf-8' }, body: '<html>' }),
      }),
      /files:read/
    )
  })
})

describe('attachments: copying a file into the ticket’s Slack thread', () => {
  it('asks for an upload address, sends the bytes there, then files it in the thread', async () => {
    const file = path.join(tmp(), '01-brief.pdf')
    fs.writeFileSync(file, '%PDF-')
    const api = []
    const posts = []
    await uploadToSlack({
      api: async (method, body) => {
        api.push({ method, body })
        return method === 'files.getUploadURLExternal'
          ? { ok: true, upload_url: 'https://files.slack.com/upload/v1/abc', file_id: 'F9' }
          : { ok: true }
      },
      fetchImpl: async (url, init) => {
        posts.push({ url, init })
        return response({ body: 'OK' })
      },
      channel: 'C0TICKETS',
      threadTs: '100.1',
      file,
      title: 'brief.pdf',
    })
    assert.deepEqual(api[0], {
      method: 'files.getUploadURLExternal',
      body: { filename: '01-brief.pdf', length: 5 },
    })
    assert.equal(posts[0].url, 'https://files.slack.com/upload/v1/abc')
    assert.equal(posts[0].init.method, 'POST')
    assert.deepEqual(api[1], {
      method: 'files.completeUploadExternal',
      body: { files: [{ id: 'F9', title: 'brief.pdf' }], channel_id: 'C0TICKETS', thread_ts: '100.1' },
    })
  })

  it('refuses to send bytes anywhere but Slack', async () => {
    const file = path.join(tmp(), 'a.pdf')
    fs.writeFileSync(file, 'x')
    await assert.rejects(
      uploadToSlack({
        api: async () => ({ ok: true, upload_url: 'https://evil.example/up', file_id: 'F9' }),
        fetchImpl: async () => response(),
        channel: 'C',
        threadTs: '1.1',
        file,
        title: 'a.pdf',
      }),
      /unexpected upload address/
    )
  })
})
