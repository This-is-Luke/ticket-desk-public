import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import {
  buildProject,
  checkTokenShape,
  manifestFromLink,
  manifestLink,
  maskSecret,
  nameManifest,
  parseEnvFile,
  pickApprover,
  readChannelId,
  readProjects,
  renderEnvFile,
  runSetup,
  writeEnvFile,
  writeProjectsFile,
} from '../lib/setup.mjs'

/** A fake file system: every write lands in a map, so a test can see exactly what was left behind. */
function fakeFs({ chmodFails = false, writeFails = false, statMode = 0o600 } = {}) {
  const files = new Map()
  const dirs = []
  const chmods = []
  return {
    files,
    dirs,
    chmods,
    mkdirSync(dir) {
      dirs.push(dir)
    },
    writeFileSync(file, text) {
      if (writeFails) throw new Error('disk full')
      files.set(file, text)
    },
    readFileSync(file) {
      if (!files.has(file)) {
        const error = new Error(`no such file: ${file}`)
        error.code = 'ENOENT'
        throw error
      }
      return files.get(file)
    },
    chmodSync(file, mode) {
      if (chmodFails) throw new Error('operation not permitted')
      chmods.push([file, mode])
    },
    statSync(file) {
      if (!files.has(file)) throw new Error(`no such file: ${file}`)
      return { mode: 0o100000 | statMode }
    },
    renameSync(from, to) {
      files.set(to, files.get(from))
      files.delete(from)
    },
    rmSync(file) {
      files.delete(file)
    },
  }
}

const tempKeys = (fs) => [...fs.files.keys()].filter((key) => key.includes('.tmp'))

describe('the Slack "create from manifest" link', () => {
  const manifest = [
    'display_information:',
    '  name: Ticket Desk',
    '  description: Tickets & messages -> work, on your own PC',
    '  background_color: "#0066CC"',
    '# a comment with a = sign',
  ].join('\n')

  it('points at Slack’s create page with the manifest in the query', () => {
    const link = manifestLink(manifest)
    assert.ok(link.startsWith('https://api.slack.com/apps?new_app=1&manifest_yaml='), link.slice(0, 60))
  })

  it('round-trips the manifest exactly', () => {
    assert.equal(manifestFromLink(manifestLink(manifest)), manifest)
  })

  it('encodes the characters that would otherwise break the query', () => {
    const encoded = manifestLink(manifest).split('manifest_yaml=')[1]
    for (const raw of ['\n', '#', '"', ' ']) {
      assert.equal(encoded.includes(raw), false, `raw ${JSON.stringify(raw)} survived encoding`)
    }
    // the only ampersand in the link is the one separating the two query parameters
    assert.equal(manifestLink(manifest).split('&').length, 2)
  })

  it('refuses a link that is not one of ours', () => {
    assert.throws(() => manifestFromLink('https://api.slack.com/apps'), /manifest_yaml/)
    assert.throws(() => manifestFromLink('not a link'), /manifest_yaml/)
  })
})

describe('token shape checks', () => {
  const good = {
    slackApp: 'xapp-1-A012345678-1234567890123-abcdef',
    slackBot: 'xoxb-123456789012-1234567890123-AbCdEfGh',
    linear: 'lin_api_AbCdEf0123456789',
  }

  it('accepts a token of the right shape, with stray whitespace trimmed', () => {
    for (const [kind, value] of Object.entries(good)) {
      assert.equal(checkTokenShape(kind, value).ok, true, kind)
      assert.equal(checkTokenShape(kind, `  ${value}\n`).ok, true, `${kind} padded`)
    }
  })

  it('rejects the wrong token in the wrong box and names the prefix it wanted', () => {
    const result = checkTokenShape('slackApp', good.slackBot)
    assert.equal(result.ok, false)
    assert.match(result.reason, /xapp-/)
  })

  it('never repeats the value back in the reason', () => {
    const result = checkTokenShape('linear', good.slackBot)
    assert.equal(result.ok, false)
    assert.equal(result.reason.includes(good.slackBot), false)
    assert.equal(result.reason.includes(good.slackBot.slice(5)), false)
  })

  it('rejects nothing, whitespace, and a prefix with nothing after it', () => {
    for (const value of ['', '   ', 'xapp-', 'xapp-123']) {
      assert.equal(checkTokenShape('slackApp', value).ok, false, JSON.stringify(value))
    }
  })

  it('throws when asked about a kind of token it does not know', () => {
    assert.throws(() => checkTokenShape('github', good.linear), /github/)
  })
})

describe('showing a secret back to the person who typed it', () => {
  it('shows the last four characters and nothing else of the value', () => {
    const masked = maskSecret('xoxb-123456789012-abcdefgh')
    assert.ok(masked.endsWith('efgh'), masked)
    assert.equal(masked.includes('abcd'), false)
    assert.equal(masked.includes('xoxb'), false)
    assert.equal(masked.includes('123456789012'), false)
  })

  it('leaks nothing from a value too short to mask', () => {
    for (const value of ['', 'ab', 'abcd']) {
      const masked = maskSecret(value)
      if (value) assert.equal(masked.includes(value), false, JSON.stringify(value))
    }
  })
})

describe('the env file text', () => {
  const values = {
    SLACK_APP_TOKEN: 'xapp-1-A012345678-1234567890123-abcdef',
    SLACK_BOT_TOKEN: 'xoxb-123456789012-1234567890123-AbCdEfGh',
    SLACK_ALLOWED_USER_IDS: ['U01234567', 'U76543210'],
    LINEAR_API_KEY: 'lin_api_AbCdEf0123456789',
    TICKET_PROJECTS_FILE: '/home/kira/.config/ticket-desk/projects.json',
  }

  it('writes one KEY=value line per setting, with comments on their own lines', () => {
    const text = renderEnvFile(values)
    assert.match(text, /^SLACK_APP_TOKEN=xapp-1-A012345678-1234567890123-abcdef$/m)
    assert.match(text, /^SLACK_ALLOWED_USER_IDS=U01234567,U76543210$/m)
    for (const line of text.split('\n')) {
      if (line && !line.startsWith('#')) assert.match(line, /^[A-Z][A-Z0-9_]*=/, line)
    }
  })

  it('leaves out optional settings that were not answered', () => {
    const text = renderEnvFile({ ...values, TICKET_CLAUDE_MODEL: '' })
    assert.equal(text.includes('TICKET_CLAUDE_MODEL='), false)
  })

  it('refuses a value with a newline in it, which systemd would read as another setting', () => {
    assert.throws(() => renderEnvFile({ ...values, LINEAR_API_KEY: 'lin_api_a\nSLACK_BOT_TOKEN=x' }), /newline/i)
  })

  it('refuses a setting it does not know, so a typo cannot go unnoticed', () => {
    assert.throws(() => renderEnvFile({ ...values, SLACK_ALLOWED_USERS: 'U0' }), /SLACK_ALLOWED_USERS/)
  })

  it('refuses to render without the settings the daemon cannot start without', () => {
    const { SLACK_BOT_TOKEN, ...missing } = values
    assert.throws(() => renderEnvFile(missing), /SLACK_BOT_TOKEN/)
  })
})

describe('writing the env file', () => {
  const values = {
    SLACK_APP_TOKEN: 'xapp-1-A012345678-1234567890123-abcdef',
    SLACK_BOT_TOKEN: 'xoxb-123456789012-1234567890123-AbCdEfGh',
    SLACK_ALLOWED_USER_IDS: 'U01234567',
  }
  const file = '/home/kira/.config/ticket-desk/env'

  it('makes the folder and leaves the file readable only by its owner', () => {
    const fs = fakeFs()
    const result = writeEnvFile({ file, values, fsImpl: fs })
    assert.equal(result.file, file)
    assert.equal(result.mode, 0o600)
    assert.deepEqual(fs.dirs, [path.dirname(file)])
    assert.ok(fs.files.has(file))
    assert.ok(fs.chmods.every(([, mode]) => mode === 0o600))
  })

  it('refuses to continue when the file cannot be made owner-only', () => {
    const fs = fakeFs({ chmodFails: true })
    assert.throws(() => writeEnvFile({ file, values, fsImpl: fs }), /600/)
    assert.equal(fs.files.has(file), false, 'the env file must not exist after a refusal')
    assert.deepEqual(tempKeys(fs), [], 'the half-written file must be cleaned up')
  })

  it('refuses to continue when the mode on disk is not 600 after all', () => {
    const fs = fakeFs({ statMode: 0o644 })
    assert.throws(() => writeEnvFile({ file, values, fsImpl: fs }), /600/)
    assert.equal(fs.files.has(file), false)
  })

  it('never leaves a partial env file when the write itself fails', () => {
    const fs = fakeFs({ writeFails: true })
    assert.throws(() => writeEnvFile({ file, values, fsImpl: fs }), /disk full/)
    assert.equal(fs.files.has(file), false)
    assert.deepEqual(tempKeys(fs), [])
  })

  it('writes somewhere else first, so a reader never sees half a file', () => {
    const seen = []
    const fs = fakeFs()
    const wrapped = {
      ...fs,
      writeFileSync(target, text) {
        seen.push(target)
        fs.writeFileSync(target, text)
      },
    }
    writeEnvFile({ file, values, fsImpl: wrapped })
    assert.equal(seen.length, 1)
    assert.notEqual(seen[0], file)
    assert.ok(seen[0].startsWith(file), seen[0])
  })
})

describe('reading an env file back', () => {
  it('reads it the way the service does, and round-trips what was written', () => {
    const values = {
      SLACK_APP_TOKEN: 'xapp-1-A0-1-abcdefgh',
      SLACK_BOT_TOKEN: 'xoxb-1-1-abcdefgh',
      SLACK_ALLOWED_USER_IDS: 'U01234567,U76543210',
      TICKET_CLAUDE_MODEL: '',
    }
    const read = parseEnvFile(renderEnvFile(values))
    assert.equal(read.SLACK_APP_TOKEN, values.SLACK_APP_TOKEN)
    assert.equal(read.SLACK_ALLOWED_USER_IDS, values.SLACK_ALLOWED_USER_IDS)
    assert.equal('TICKET_CLAUDE_MODEL' in read, false)
  })

  it('skips comments and anything that is not a setting', () => {
    const read = parseEnvFile('# a comment\n\nnot a setting\n=nokey\nSLACK_BOT_TOKEN="xoxb-quoted"\n')
    assert.deepEqual(read, { SLACK_BOT_TOKEN: 'xoxb-quoted' })
  })
})

describe('writing projects.json', () => {
  const projects = [
    {
      id: 'dawn-maps',
      name: 'Dawn Maps',
      channelId: 'C0123ABCD',
      repoDir: '/home/kira/dev/dawn-maps',
      mode: 'in-place',
      intake: { kind: 'poll', teamKey: 'DT', linearProject: 'Dawn Maps' },
      profile: 'generic',
    },
  ]
  const file = '/home/kira/.config/ticket-desk/projects.json'

  it('hands exactly what it is about to write to the validator, and writes valid JSON', () => {
    const fs = fakeFs()
    const seen = []
    const validateProjects = (raw, options) => {
      seen.push([raw, options])
      return raw
    }
    const result = writeProjectsFile({ file, projects, fsImpl: fs, validateProjects, profileNames: ['generic'] })
    assert.equal(result.count, 1)
    const written = JSON.parse(fs.files.get(file))
    assert.deepEqual(written, { projects })
    assert.deepEqual(seen[0][0], written.projects)
    assert.deepEqual(seen[0][1], { profileNames: ['generic'] })
    assert.ok(fs.files.get(file).endsWith('\n'))
  })

  it('writes nothing at all when the validator rejects the projects', () => {
    const fs = fakeFs()
    const validateProjects = () => {
      throw new Error('dawn-maps: channelId must be a Slack channel id')
    }
    assert.throws(
      () => writeProjectsFile({ file, projects, fsImpl: fs, validateProjects, profileNames: ['generic'] }),
      /channelId/
    )
    assert.equal(fs.files.has(file), false)
    assert.deepEqual(tempKeys(fs), [])
  })
})

describe('building a project from the wizard’s answers', () => {
  const allowed = new Set([
    'id',
    'name',
    'channelId',
    'repoDir',
    'mode',
    'worktreeRoot',
    'baseBranch',
    'intake',
    'profile',
    'allow',
    'mcpConfig',
    'mcpAllow',
    'approvers',
    'release',
    'notifyRequester',
  ])

  it('turns the name into an id and keeps to the keys the contract allows', () => {
    const project = buildProject({
      name: 'Dawn Maps!',
      repoDir: '/home/kira/dev/dawn-maps',
      mode: 'in-place',
      profile: 'generic',
    })
    assert.equal(project.id, 'dawn-maps')
    assert.equal(project.channelId, null)
    for (const key of Object.keys(project)) assert.ok(allowed.has(key), `unknown key ${key}`)
  })

  it('gives an id that starts with a letter even when the name does not', () => {
    assert.match(buildProject({ name: '2026 Review', repoDir: '/r', mode: 'in-place' }).id, /^[a-z][a-z0-9-]{0,30}$/)
  })

  it('asks for a worktree root only in worktree mode', () => {
    const worktree = buildProject({
      name: 'Window Shop',
      repoDir: '/r',
      mode: 'worktree',
      worktreeRoot: '/r-trees',
      baseBranch: 'main',
    })
    assert.equal(worktree.worktreeRoot, '/r-trees')
    assert.equal(worktree.baseBranch, 'main')
    const inPlace = buildProject({ name: 'Window Shop', repoDir: '/r', mode: 'in-place', worktreeRoot: '/r-trees' })
    assert.equal('worktreeRoot' in inPlace, false)
    assert.equal('baseBranch' in inPlace, false)
  })

  it('reads the intake from the Linear answers', () => {
    const poll = buildProject({ name: 'A', repoDir: '/r', mode: 'in-place', teamKey: 'dt', linearProject: 'Dawn Maps' })
    assert.deepEqual(poll.intake, { kind: 'poll', teamKey: 'DT', linearProject: 'Dawn Maps' })
    const webhook = buildProject({ name: 'A', repoDir: '/r', mode: 'in-place', teamKeys: ['ws', 'dt'] })
    assert.deepEqual(webhook.intake, { kind: 'webhook', teamKeys: ['WS', 'DT'] })
    const none = buildProject({ name: 'A', repoDir: '/r', mode: 'in-place' })
    assert.deepEqual(none.intake, { kind: 'none' })
  })

  it('keeps a channel id when one was given', () => {
    assert.equal(buildProject({ name: 'A', repoDir: '/r', mode: 'in-place', channelId: 'C0123ABCD' }).channelId, 'C0123ABCD')
  })

  it('refuses an answer it cannot turn into a valid project', () => {
    assert.throws(() => buildProject({ name: '', repoDir: '/r', mode: 'in-place' }), /name/)
    assert.throws(() => buildProject({ name: 'A', repoDir: 'relative/path', mode: 'in-place' }), /absolute/)
    assert.throws(() => buildProject({ name: 'A', repoDir: '/r', mode: 'worktree' }), /worktreeRoot/)
    assert.throws(() => buildProject({ name: 'A', repoDir: '/r', mode: 'sideways' }), /mode/)
  })
})

describe('finding the approver from the channel', () => {
  const messages = [
    { ts: '30', text: 'posted by the desk itself', bot_id: 'B0001', user: 'U0BOT0000' },
    { ts: '20', user: 'U01234567', text: 'hello' },
    { ts: '10', user: 'U76543210', text: 'older' },
  ]

  it('takes the newest message written by a person', () => {
    assert.deepEqual(pickApprover(messages, { botUserId: 'U0BOT0000' }), { userId: 'U01234567', ts: '20' })
  })

  it('skips joins, leaves and other channel noise', () => {
    const noisy = [{ ts: '40', user: 'U01234567', subtype: 'channel_join' }, ...messages]
    assert.deepEqual(pickApprover(noisy, { botUserId: 'U0BOT0000' }), { userId: 'U01234567', ts: '20' })
  })

  it('finds nobody rather than guessing', () => {
    assert.equal(pickApprover([], {}), null)
    assert.equal(pickApprover([{ ts: '1', bot_id: 'B1', user: 'U0BOT0000' }], { botUserId: 'U0BOT0000' }), null)
    assert.equal(pickApprover([{ ts: '1', user: 'nonsense' }], {}), null)
  })
})

describe('the wizard, from one end to the other', () => {
  const MANIFEST = [
    'display_information:',
    '  name: Ticket Desk',
    '  description: Tickets become work on your own computer.',
    'features:',
    '  bot_user:',
    '    display_name: Ticket Desk',
  ].join('\n')

  const paths = {
    envFile: '/home/kira/.config/ticket-desk/env',
    projectsFile: '/home/kira/.config/ticket-desk/projects.json',
    stateDir: '/home/kira/.local/state/ticket-desk',
  }

  /** A terminal that answers from a script, and keeps everything printed for inspection. */
  function fakeIo(answers) {
    const asked = []
    const printed = []
    const next = (question) => {
      asked.push(question)
      if (answers.length === 0) throw new Error(`the wizard asked more than the script answers: ${question}`)
      return String(answers.shift())
    }
    return {
      asked,
      printed,
      left: () => answers.length,
      print: (line = '') => printed.push(line),
      ask: async (question) => next(question),
      askHidden: async (question) => next(question),
      confirm: async (question) => /^y/i.test(next(question)),
      text: () => printed.join('\n'),
    }
  }

  const ok = async () => ({ ok: true })
  const verifiers = { slackApp: ok, slackBot: ok, linear: ok }
  const deps = (io, overrides = {}) => ({
    io,
    paths,
    manifestYaml: MANIFEST,
    verifiers,
    profileNames: ['generic', 'node-web', 'unreal'],
    validateProjects: () => {},
    installService: async () => ({ kind: 'systemd', message: 'systemd: wrote the unit' }),
    runDoctor: async () => ({ ok: true }),
    ...overrides,
  })

  const TOKENS = ['xapp-1-A000-1-abcdefgh', 'xoxb-1111-2222-abcdefgh', 'lin_api_abcdefghij']

  it('keeps going when the desk has not been invited to the channel yet', async () => {
    // The blocker: conversations.history needs the desk to be a member, and the guides used to
    // put /invite after setup. The failure escaped runSetup and all three tokens were lost.
    let invited = false
    const io = fakeIo([
      'Dawn Maps Desk (Kira)', // the app name
      '', // Enter, once the app is installed
      ...TOKENS,
      'C0DAWNMAPS', // the channel
      '', // Enter: try to detect me
      '', // Enter: try again, now that the desk is in the channel
      'y', // yes, that is me
      'Dawn Maps',
      '/home/kira/dev/dawn-maps',
      'in-place',
      'generic',
      'C0DAWNMAPS',
      '', // no Linear team key
    ])
    const fsImpl = fakeFs()
    const result = await runSetup(
      deps(io, {
        fsImpl,
        slack: {
          channels: async () => [],
          history: async () => {
            if (!invited) {
              invited = true
              throw new Error('Slack could not read that channel: not_in_channel')
            }
            return [{ ts: '20', user: 'U0KIRA000', text: 'hello' }]
          },
          botUserId: async () => 'U0BOT0000',
        },
      })
    )

    assert.equal(result.ok, true)
    assert.match(io.text(), /not_in_channel/)
    assert.match(io.text(), /type \/invite and pick this desk’s app/)
    assert.equal(io.left(), 0, 'every scripted answer was used')
    // The tokens were kept, which is the whole point: they are not asked for twice.
    const env = parseEnvFile(fsImpl.files.get(paths.envFile))
    assert.equal(env.SLACK_APP_TOKEN, TOKENS[0])
    assert.equal(env.SLACK_ALLOWED_USER_IDS, 'U0KIRA000')
  })

  it('takes a member id typed by hand, and a channel chosen from the list', async () => {
    const io = fakeIo([
      '', // keep the default app name
      '',
      ...TOKENS,
      '2', // the second channel in the list
      'U0KIRA000', // the member id, pasted
      'Dawn Maps',
      '/home/kira/dev/dawn-maps',
      'in-place',
      'generic',
      '', // keep the channel chosen above
      '',
    ])
    const fsImpl = fakeFs()
    const result = await runSetup(
      deps(io, {
        fsImpl,
        slack: {
          channels: async () => [
            { id: 'C0OTHER00', name: 'general' },
            { id: 'C0DAWNMAPS', name: 'dawn-maps' },
          ],
          history: async () => assert.fail('it should not need to read the channel'),
          botUserId: async () => 'U0BOT0000',
        },
      })
    )
    assert.equal(result.ok, true)
    assert.equal(result.project.channelId, 'C0DAWNMAPS')
    assert.match(io.text(), /2\. #dawn-maps \(C0DAWNMAPS\)/)
  })

  it('never writes over the projects already on file', async () => {
    // README.md and both guides promise setup is safe to re-run. It used to replace
    // projects.json with the single project it had just asked about.
    const io = fakeIo(['', '', ...TOKENS])
    const fsImpl = fakeFs()
    fsImpl.files.set(
      paths.projectsFile,
      JSON.stringify({
        projects: [
          { id: 'dawn-maps', name: 'Dawn Maps', repoDir: '/home/kira/dev/dawn-maps' },
          { id: 'windowshop', name: 'WindowShop', repoDir: '/home/kira/dev/windowshop' },
        ],
      })
    )
    const result = await runSetup(
      deps(io, {
        fsImpl,
        existingEnv: { SLACK_ALLOWED_USER_IDS: 'U0KIRA000' },
        slack: { channels: async () => [], history: async () => [], botUserId: async () => 'U0BOT' },
      })
    )
    assert.equal(result.ok, true)
    assert.equal(result.projects, 2)
    const written = JSON.parse(fsImpl.files.get(paths.projectsFile))
    assert.deepEqual(written.projects.map((item) => item.id), ['dawn-maps', 'windowshop'])
    assert.match(io.text(), /already describes 2 project\(s\)/)
    assert.match(io.text(), /ticket-desk project add/)
  })

  it('stops rather than replace a projects file it cannot read', async () => {
    const io = fakeIo(['', '', ...TOKENS])
    const fsImpl = fakeFs()
    fsImpl.files.set(paths.projectsFile, '{ this is not json')
    await assert.rejects(
      runSetup(
        deps(io, {
          fsImpl,
          existingEnv: { SLACK_ALLOWED_USER_IDS: 'U0KIRA000' },
          slack: { channels: async () => [], history: async () => [], botUserId: async () => 'U0BOT' },
        })
      ),
      /not valid JSON/
    )
    assert.equal(fsImpl.files.get(paths.projectsFile), '{ this is not json')
  })

  it('finishes the health check even when it cannot install the login service', async () => {
    // bin/ticket-desk.mjs used to let this throw out of runSetup, after the env file and
    // projects.json had been written, under a line saying nothing had been changed.
    const io = fakeIo([
      '',
      '',
      ...TOKENS,
      'Dawn Maps',
      '/home/kira/dev/dawn-maps',
      'in-place',
      'generic',
      'C0DAWNMAPS',
      '',
    ])
    const fsImpl = fakeFs()
    let healthChecked = false
    const result = await runSetup(
      deps(io, {
        fsImpl,
        existingEnv: { SLACK_ALLOWED_USER_IDS: 'U0KIRA000' },
        slack: { channels: async () => [], history: async () => [], botUserId: async () => 'U0BOT' },
        installService: async () => {
          throw new Error('could not work out your Windows Startup folder')
        },
        runDoctor: async () => {
          healthChecked = true
          return { ok: false }
        },
      })
    )
    assert.equal(result.ok, false)
    assert.equal(healthChecked, true, 'the health check still ran')
    assert.match(io.text(), /could not be set to start on its own/)
    assert.match(io.text(), /node bin\/ticket-desk\.mjs run/)
    assert.ok(fsImpl.files.has(paths.envFile), 'the env file was written and kept')
  })

  it('puts the owner’s own app name into the manifest link it prints', async () => {
    // Two desks in one workspace cannot both be called Ticket Desk: /invite would offer two
    // identical entries, and no instruction could say which one to pick.
    assert.match(nameManifest(MANIFEST, 'Dawn Maps Desk (Kira)'), /^ {2}name: Dawn Maps Desk \(Kira\)$/m)
    assert.match(nameManifest(MANIFEST, 'Dawn Maps Desk (Kira)'), /^ {4}display_name: Dawn Maps Desk \(Kira\)$/m)
    assert.equal(nameManifest(MANIFEST, ''), MANIFEST)
    assert.equal(nameManifest(MANIFEST, 'Ticket Desk'), MANIFEST)
    assert.throws(() => nameManifest(MANIFEST, 'Kira\nname: evil'), /Slack app name/)
    assert.throws(() => nameManifest(MANIFEST, 'x'.repeat(36)), /Slack app name/)

    const io = fakeIo(['Kira’s Desk'])
    await assert.rejects(
      runSetup(deps(io, { fsImpl: fakeFs(), slack: {} })),
      /Slack app name/,
      'a name Slack would not take is refused before anything is written'
    )
  })
})

describe('reading a Slack channel id out of what was pasted', () => {
  it('takes an id, and finds one inside a link', () => {
    assert.equal(readChannelId('C0123ABCD'), 'C0123ABCD')
    assert.equal(readChannelId('  G0123ABCD '), 'G0123ABCD')
    assert.equal(readChannelId('https://app.slack.com/client/T0AAAAAAA/C0123ABCD'), 'C0123ABCD')
  })

  it('refuses a name, which carries no id at all', () => {
    for (const typed of ['#dawn-maps', 'dawn-maps', '', 'C012', undefined]) {
      assert.equal(readChannelId(typed), null, String(typed))
    }
  })
})
