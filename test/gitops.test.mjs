import crypto from 'node:crypto'
import { describe, it, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import {
  parseGitCommand,
  isSafeBranch,
  readGit,
  describePull,
  executePull,
  describePush,
  executePush,
  encodeGitAction,
  decodeGitAction,
  buildGitConfirmCard,
} from '../lib/gitops.mjs'

// The machine's own git configuration must not change what these tests see (a global
// pull.rebase, push.followTags or signing setting would), so every git here reads none.
process.env.GIT_CONFIG_GLOBAL = '/dev/null'
process.env.GIT_CONFIG_NOSYSTEM = '1'

const realRun = promisify(execFile)
const SHA_A = 'a'.repeat(40)
const SHA_B = 'b'.repeat(40)

/** A real `run` that also records every call, so tests can assert on the exact arguments. */
function recordingRun() {
  const calls = []
  const run = (file, args, options) => {
    calls.push({ file, args: [...args], options })
    return realRun(file, args, options)
  }
  return { run, calls }
}

function sh(cwd, ...args) {
  return execFileSync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args],
    { cwd, stdio: 'pipe', encoding: 'utf8' }
  ).trim()
}

function commit(dir, message, files = { [`f-${Math.random().toString(36).slice(2)}.txt`]: 'x\n' }) {
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true })
    fs.writeFileSync(path.join(dir, name), content)
  }
  sh(dir, 'add', '-A')
  sh(dir, 'commit', '-q', '-m', message)
  return sh(dir, 'rev-parse', 'HEAD')
}

const roots = []
/** A bare "origin", a working clone of it with one pushed commit, and a second clone. */
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ticket-desk-gitops-'))
  roots.push(root)
  const origin = path.join(root, 'origin.git')
  sh(root, 'init', '-q', '--bare', '-b', 'main', origin)
  const work = path.join(root, 'work')
  sh(root, 'clone', '-q', origin, work)
  commit(work, 'first', { 'a.txt': 'a\n' })
  sh(work, 'push', '-q', '-u', 'origin', 'main')
  const other = path.join(root, 'other')
  sh(root, 'clone', '-q', origin, other)
  const remoteSha = (ref) => {
    try {
      return sh(root, '--git-dir', origin, 'rev-parse', '--verify', '--quiet', ref)
    } catch {
      return null
    }
  }
  return { root, origin, work, other, remoteSha }
}

after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true })
})

const fenceCount = (text) => text.split('```').length - 1

describe('parseGitCommand: a fixed list, whole message only', () => {
  it('recognises each command, whatever the case and surrounding space', () => {
    assert.equal(parseGitCommand('git status'), 'status')
    assert.equal(parseGitCommand('  GIT STATUS  '), 'status')
    assert.equal(parseGitCommand('Git Log'), 'log')
    assert.equal(parseGitCommand('git diff'), 'diff')
    assert.equal(parseGitCommand('BRANCHES'), 'branches')
    assert.equal(parseGitCommand('pull'), 'pull')
    assert.equal(parseGitCommand('Push\n'), 'push')
  })

  it('returns null for anything else, including extra words', () => {
    for (const text of [
      'git status; rm -rf',
      'git status; rm -rf /',
      'git push --force',
      'push origin main',
      'PULL please',
      'git pull',
      'git push',
      'status',
      'log',
      'git status\nrm -rf /',
      'git status && echo hi',
      '`git status`',
      'git branches',
      '',
      '   ',
    ]) {
      assert.equal(parseGitCommand(text), null, JSON.stringify(text))
    }
    assert.equal(parseGitCommand(undefined), null)
    assert.equal(parseGitCommand(null), null)
    assert.equal(parseGitCommand(42), null)
    assert.equal(parseGitCommand({ toString: () => 'pull' }), null)
  })
})

describe('isSafeBranch', () => {
  it('accepts ordinary branch names', () => {
    for (const name of ['main', 'ticket/ws-7', 'release/1.2.3', 'a', 'A_b.c-d', 'x'.repeat(120), 'a.b/c_d']) {
      assert.equal(isSafeBranch(name), true, name)
    }
  })

  it('refuses names that git or a shell would read as something else', () => {
    for (const name of [
      '',
      '-x',
      '--force',
      '-',
      'a..b',
      '..',
      '/a',
      'a/',
      '/',
      'a.lock',
      'feature/x.lock',
      'a b',
      'a;b',
      'a~1',
      'a^',
      'a:b',
      'a\nb',
      '$(id)',
      '`id`',
      'café',
      '+main',
      'main@{u}',
      'x'.repeat(121),
    ]) {
      assert.equal(isSafeBranch(name), false, JSON.stringify(name))
    }
    for (const value of [null, undefined, 1, ['main'], { name: 'main' }]) {
      assert.equal(isSafeBranch(value), false, String(value))
    }
  })
})

describe('encodeGitAction / decodeGitAction', () => {
  it('round-trips a pull and a push, with and without a thread', () => {
    const pull = { kind: 'pull', projectId: 'windowshop', branch: 'main', sha: SHA_A }
    assert.deepEqual(decodeGitAction(encodeGitAction(pull)), pull)
    const push = { kind: 'push', projectId: 'p-2', branch: 'ticket/ws-7', sha: SHA_B, threadTs: '1700000000.123456' }
    assert.deepEqual(decodeGitAction(encodeGitAction(push)), push)
    assert.deepEqual(decodeGitAction(encodeGitAction({ ...pull, threadTs: null })), pull)
  })

  it('is a compact JSON string that fits a Slack button value', () => {
    const value = encodeGitAction({ kind: 'push', projectId: 'a', branch: 'x'.repeat(120), sha: SHA_A, threadTs: '1.2' })
    assert.equal(typeof value, 'string')
    assert.doesNotThrow(() => JSON.parse(value))
    assert.ok(value.length < 400, String(value.length))
    assert.equal(/\s/.test(value), false)
  })

  it('refuses to encode anything it would refuse to decode', () => {
    assert.throws(() => encodeGitAction({ kind: 'merge', projectId: 'a', branch: 'main', sha: SHA_A }))
    assert.throws(() => encodeGitAction({ kind: 'push', projectId: 'a', branch: '-f', sha: SHA_A }))
    assert.throws(() => encodeGitAction({ kind: 'push', projectId: 'a', branch: 'main', sha: 'abc1234' }))
  })

  it('returns null for malformed input', () => {
    for (const value of ['not json', '{', '', 'null', '[]', '"pull"', '42', 'true', undefined, null, 7, {}]) {
      assert.equal(decodeGitAction(value), null, JSON.stringify(value))
    }
    assert.equal(decodeGitAction(`{"k":"pull","p":"a","b":"main","s":"${SHA_A}"${' '.repeat(3000)}}`), null)
  })

  it('validates every field and returns null on anything else', () => {
    const good = { kind: 'push', projectId: 'web', branch: 'main', sha: SHA_A }
    const variant = (patch) => {
      const raw = JSON.parse(encodeGitAction(good))
      return JSON.stringify(patch(raw))
    }
    assert.notEqual(decodeGitAction(variant((v) => v)), null)
    const bad = {
      'wrong kind': (v) => ({ ...v, k: 'merge' }),
      'kind as array': (v) => ({ ...v, k: ['push'] }),
      'project id uppercase': (v) => ({ ...v, p: 'Web' }),
      'project id leading digit': (v) => ({ ...v, p: '1web' }),
      'project id too long': (v) => ({ ...v, p: 'a'.repeat(32) }),
      'project id path': (v) => ({ ...v, p: '../web' }),
      'branch leading dash': (v) => ({ ...v, b: '-f' }),
      'branch force flag': (v) => ({ ...v, b: '--force' }),
      'branch dot dot': (v) => ({ ...v, b: 'a..b' }),
      'branch with space': (v) => ({ ...v, b: 'main --force' }),
      'branch number': (v) => ({ ...v, b: 7 }),
      'short sha': (v) => ({ ...v, s: 'abc1234' }),
      'uppercase sha': (v) => ({ ...v, s: 'A'.repeat(40) }),
      'non-hex sha': (v) => ({ ...v, s: 'g'.repeat(40) }),
      'bad thread': (v) => ({ ...v, t: 'not-a-ts' }),
      'unknown key': (v) => ({ ...v, x: 1 }),
      'missing sha': ({ s, ...v }) => v,
      'missing branch': ({ b, ...v }) => v,
    }
    for (const [name, patch] of Object.entries(bad)) {
      assert.equal(decodeGitAction(variant(patch)), null, name)
    }
  })
})

describe('readGit: text for Slack, from fixed commands', () => {
  const fakeRun = (stdoutFor) => async (file, args) => {
    assert.equal(file, 'git')
    return { stdout: stdoutFor(args), stderr: '' }
  }

  it('escapes &, < and >, and output backticks cannot close the code block', async () => {
    const hostile = 'abc1234  2 hours ago  ``` <!channel> & <https://evil.example|click> `x`\n'
    const { text } = await readGit({
      verb: 'log',
      cwd: '/repo',
      run: fakeRun((args) => (args.includes('log') ? hostile : 'main\n')),
    })
    assert.equal(text.includes('<!channel>'), false)
    assert.equal(text.includes('<https://evil'), false)
    assert.match(text, /&lt;!channel&gt; &amp; &lt;https:\/\/evil\.example\|click&gt;/)
    assert.equal(fenceCount(text), 2)
    const [summary, ...rest] = text.split('\n')
    assert.equal(summary.includes('```'), false)
    assert.equal(rest[0], '```')
    assert.equal(text.endsWith('```'), true)
  })

  it('cuts long output to 2800 characters and says how much was cut', async () => {
    const lines = Array.from({ length: 400 }, (_, i) => `${String(i).padStart(7, '0')}  1 day ago  subject number ${i}`)
    const raw = lines.join('\n') + '\n'
    const { text } = await readGit({
      verb: 'log',
      cwd: '/repo',
      run: fakeRun((args) => (args.includes('log') ? raw : 'main\n')),
    })
    assert.ok(text.length <= 2800, String(text.length))
    assert.equal(fenceCount(text), 2)
    const note = text.split('\n').at(-1)
    const match = note.match(/(\d+) more lines?, (\d+) characters/)
    assert.ok(match, note)
    const shown = text.split('```')[1].trim().split('\n').length
    assert.equal(shown + Number(match[1]), 400)
    assert.ok(Number(match[2]) > 0)
  })

  it('cuts a single huge line too, without leaving half an escape', async () => {
    const { text } = await readGit({
      verb: 'log',
      cwd: '/repo',
      run: fakeRun((args) => (args.includes('log') ? '<'.repeat(5000) : 'main\n')),
    })
    assert.ok(text.length <= 2800, String(text.length))
    assert.equal(fenceCount(text), 2)
    assert.equal(/&l?t?\n/.test(text.replace(/&lt;/g, '')), false)
    assert.match(text, /characters/)
  })

  it('keeps credentials in URLs out of what it shows', async () => {
    const { text } = await readGit({
      verb: 'log',
      cwd: '/repo',
      run: fakeRun((args) => (args.includes('log') ? 'abc  now  fetch https://user:s3cret@github.com/x/y.git\n' : 'main\n')),
    })
    assert.equal(text.includes('s3cret'), false)
    assert.match(text, /https:\/\/github\.com\/x\/y\.git/)
  })

  it('refuses an unknown verb and a relative folder', async () => {
    const run = async () => assert.fail('git must not run')
    await assert.rejects(readGit({ verb: 'push', cwd: '/repo', run }), /unknown/)
    await assert.rejects(readGit({ verb: 'status; rm', cwd: '/repo', run }), /unknown/)
    await assert.rejects(readGit({ verb: 'status', cwd: 'repo', run }), /absolute/)
  })

  it('status: branch, ahead/behind its upstream and the changed files', async () => {
    const { work, other } = fixture()
    commit(other, 'from elsewhere')
    sh(other, 'push', '-q', 'origin', 'main')
    sh(work, 'fetch', '-q', 'origin')
    commit(work, 'local work')
    fs.writeFileSync(path.join(work, 'a.txt'), 'changed\n')
    fs.writeFileSync(path.join(work, 'new.txt'), 'new\n')
    const { text } = await readGit({ verb: 'status', cwd: work, run: realRun })
    const summary = text.split('\n')[0]
    assert.match(summary, /main/)
    assert.match(summary, /1 ahead/)
    assert.match(summary, /1 behind/)
    assert.match(summary, /origin\/main/)
    assert.match(summary, /2 changed files/)
    assert.match(text, /## main\.\.\.origin\/main \[ahead 1, behind 1\]/)
    assert.match(text, / M a\.txt/)
    assert.match(text, /\?\? new\.txt/)
  })

  it('status: says plainly when there is no upstream or HEAD is detached', async () => {
    const { work } = fixture()
    sh(work, 'switch', '-q', '-c', 'feature')
    assert.match((await readGit({ verb: 'status', cwd: work, run: realRun })).text.split('\n')[0], /no upstream/)
    sh(work, 'switch', '-q', '--detach', 'main')
    assert.match((await readGit({ verb: 'status', cwd: work, run: realRun })).text.split('\n')[0], /detached/)
  })

  it('log: the last 15 commits, one line each with short sha, date and subject', async () => {
    const { work } = fixture()
    for (let i = 1; i <= 20; i++) commit(work, `change ${i}`)
    const { text } = await readGit({ verb: 'log', cwd: work, run: realRun })
    const body = text.split('```')[1].trim().split('\n')
    assert.equal(body.length, 15)
    assert.match(body[0], /^[0-9a-f]{7,}\s+.*ago\s+change 20$/)
    assert.match(body[14], /change 6$/)
    assert.match(text.split('\n')[0], /15/)
  })

  it('diff: the stat for uncommitted work, then the diff itself, staged or not', async () => {
    const { work } = fixture()
    fs.writeFileSync(path.join(work, 'a.txt'), 'a\nunstaged line\n')
    fs.writeFileSync(path.join(work, 'b.txt'), 'staged line\n')
    sh(work, 'add', 'b.txt')
    const { text } = await readGit({ verb: 'diff', cwd: work, run: realRun })
    const body = text.split('```')[1]
    assert.match(body, /a\.txt \| 1 \+/)
    assert.match(body, /b\.txt \| 1 \+/)
    assert.ok(body.indexOf('2 files changed') < body.indexOf('diff --git'))
    assert.match(body, /\+unstaged line/)
    assert.match(body, /\+staged line/)
  })

  it('diff: says so when there is nothing uncommitted', async () => {
    const { work } = fixture()
    const { text } = await readGit({ verb: 'diff', cwd: work, run: realRun })
    assert.match(text.split('\n')[0], /[Nn]o uncommitted/)
  })

  it('branches: local branches, the current one marked, each with its last commit date', async () => {
    const { work } = fixture()
    sh(work, 'branch', 'feature/one')
    sh(work, 'switch', '-q', '-c', 'feature/two')
    const { text } = await readGit({ verb: 'branches', cwd: work, run: realRun })
    const body = text.split('```')[1].split('\n').filter((line) => line.trim() !== '')
    assert.equal(body.length, 3)
    assert.match(body.find((line) => line.includes('feature/two')), /^\* feature\/two\s+.*ago$/)
    assert.match(body.find((line) => line.includes('feature/one')), /^ {2}feature\/one\s+.*ago$/)
    assert.match(body.find((line) => line.includes('main')), /^ {2}main\s+.*ago$/)
    assert.match(text.split('\n')[0], /feature\/two/)
  })
})

describe('describePull', () => {
  it('fetches first, then lists what would arrive', async () => {
    const { work, other } = fixture()
    commit(other, 'incoming one')
    commit(other, 'incoming two')
    sh(other, 'push', '-q', 'origin', 'main')
    const { run, calls } = recordingRun()
    const d = await describePull({ cwd: work, run })
    // The repository's own settings are checked first (review fix); fetching is the first thing that touches the remote.
    assert.deepEqual(calls.filter((call) => call.args[0] !== 'config')[0].args, ['fetch', '--quiet', 'origin'])
    assert.equal(d.branch, 'main')
    assert.equal(d.upstream, 'origin/main')
    assert.equal(d.behind, 2)
    assert.equal(d.ahead, 0)
    assert.deepEqual(d.dirtyFiles, [])
    assert.equal(d.incoming.length, 2)
    assert.match(d.incoming[0], /^[0-9a-f]{7,} incoming two$/)
    assert.match(d.incoming[1], /incoming one$/)
    assert.equal(d.canPull, true)
    assert.equal(d.sha, sh(work, 'rev-parse', 'HEAD'))
  })

  it('caps incoming at 15', async () => {
    const { work, other } = fixture()
    for (let i = 0; i < 17; i++) commit(other, `c${i}`)
    sh(other, 'push', '-q', 'origin', 'main')
    const d = await describePull({ cwd: work, run: realRun })
    assert.equal(d.behind, 17)
    assert.equal(d.incoming.length, 15)
  })

  it('refuses when there is nothing to pull', async () => {
    const { work } = fixture()
    const d = await describePull({ cwd: work, run: realRun })
    assert.equal(d.canPull, false)
    assert.match(d.reason, /up to date/)
  })

  it('refuses when the branch has diverged', async () => {
    const { work, other } = fixture()
    commit(other, 'theirs')
    sh(other, 'push', '-q', 'origin', 'main')
    commit(work, 'ours')
    const d = await describePull({ cwd: work, run: realRun })
    assert.equal(d.ahead, 1)
    assert.equal(d.behind, 1)
    assert.equal(d.canPull, false)
    assert.match(d.reason, /diverged/)
  })

  it('refuses with no upstream, and on a detached HEAD', async () => {
    const { work } = fixture()
    sh(work, 'switch', '-q', '-c', 'feature')
    const noUpstream = await describePull({ cwd: work, run: realRun })
    assert.equal(noUpstream.branch, 'feature')
    assert.equal(noUpstream.upstream, null)
    assert.equal(noUpstream.canPull, false)
    assert.match(noUpstream.reason, /upstream/)

    sh(work, 'switch', '-q', '--detach', 'main')
    const detached = await describePull({ cwd: work, run: realRun })
    assert.equal(detached.branch, null)
    assert.equal(detached.canPull, false)
    assert.match(detached.reason, /detached/)
  })

  it('reports uncommitted files without refusing', async () => {
    const { work, other } = fixture()
    commit(other, 'incoming')
    sh(other, 'push', '-q', 'origin', 'main')
    fs.writeFileSync(path.join(work, 'a.txt'), 'edited\n')
    fs.writeFileSync(path.join(work, 'scratch.txt'), 'new\n')
    const d = await describePull({ cwd: work, run: realRun })
    assert.deepEqual([...d.dirtyFiles].sort(), ['a.txt', 'scratch.txt'])
    assert.equal(d.canPull, true)
  })

  it('says why when origin cannot be fetched', async () => {
    const { work } = fixture()
    sh(work, 'remote', 'remove', 'origin')
    const d = await describePull({ cwd: work, run: realRun })
    assert.equal(d.canPull, false)
    assert.ok(d.reason.length > 0)
  })
})

/** What the push card carries to prove the address is unchanged (review fix, invariant 11). */
const remoteIdOf = (dir) =>
  crypto.createHash('sha256').update(sh(dir, 'remote', 'get-url', '--push', 'origin')).digest('hex').slice(0, 16)

describe('executePull', () => {
  it('fast-forwards to what was described, and nothing else', async () => {
    const { work, other } = fixture()
    commit(other, 'incoming')
    sh(other, 'push', '-q', 'origin', 'main')
    const d = await describePull({ cwd: work, run: realRun })
    const { run, calls } = recordingRun()
    const result = await executePull({ cwd: work, expectedSha: d.sha, expectedUpstream: d.upstreamSha, branch: d.branch, run })
    assert.equal(result.ok, true, result.text)
    assert.equal(sh(work, 'rev-parse', 'HEAD'), sh(other, 'rev-parse', 'HEAD'))
    // Review fix (design-control invariant 10): to the commit shown, by id, fast-forward only.
    const pull = calls.find((call) => call.args[0] === 'merge')
    assert.ok(pull.args.includes('--ff-only'))
    assert.ok(pull.args.includes(d.upstreamSha))
    assert.equal(pull.args.some((arg) => /^--(rebase|no-ff|squash|force|autostash)/.test(arg)), false)
    assert.equal(fenceCount(result.text), 2)
  })

  it('refuses when HEAD has moved since the card, and does not pull', async () => {
    const { work, other } = fixture()
    commit(other, 'incoming')
    sh(other, 'push', '-q', 'origin', 'main')
    const d = await describePull({ cwd: work, run: realRun })
    const moved = commit(work, 'moved meanwhile')
    const { run, calls } = recordingRun()
    const result = await executePull({ cwd: work, expectedSha: d.sha, expectedUpstream: d.upstreamSha, branch: d.branch, run })
    assert.equal(result.ok, false)
    assert.match(result.text, /moved|no longer/)
    assert.equal(calls.some((call) => call.args[0] === 'pull' || call.args[0] === 'merge'), false)
    assert.equal(sh(work, 'rev-parse', 'HEAD'), moved)
  })

  it('refuses a malformed sha without running git', async () => {
    const run = async () => assert.fail('git must not run')
    for (const expectedSha of ['abc1234', 'A'.repeat(40), '', undefined, '-f']) {
      const result = await executePull({ cwd: '/repo', expectedSha, run })
      assert.equal(result.ok, false)
    }
  })

  it('never merges or rebases a diverged branch, even when the repository asks to rebase', async () => {
    const { work, other } = fixture()
    commit(other, 'theirs')
    sh(other, 'push', '-q', 'origin', 'main')
    const ours = commit(work, 'ours')
    sh(work, 'config', 'pull.rebase', 'true')
    sh(work, 'fetch', '-q', 'origin')
    const result = await executePull({ cwd: work, expectedSha: ours, expectedUpstream: sh(work, 'rev-parse', 'origin/main'), branch: 'main', run: realRun })
    assert.equal(result.ok, false)
    assert.equal(sh(work, 'rev-parse', 'HEAD'), ours)
    assert.equal(sh(work, 'rev-list', '--count', 'HEAD'), '2')
  })

  it('leaves an uncommitted file alone when an incoming commit would overwrite it', async () => {
    const { work, other } = fixture()
    commit(other, 'theirs edits a', { 'a.txt': 'theirs\n' })
    sh(other, 'push', '-q', 'origin', 'main')
    const head = sh(work, 'rev-parse', 'HEAD')
    fs.writeFileSync(path.join(work, 'a.txt'), 'mine, not committed\n')
    sh(work, 'fetch', '-q', 'origin')
    const result = await executePull({ cwd: work, expectedSha: head, expectedUpstream: sh(work, 'rev-parse', 'origin/main'), branch: 'main', run: realRun })
    assert.equal(result.ok, false)
    assert.equal(fs.readFileSync(path.join(work, 'a.txt'), 'utf8'), 'mine, not committed\n')
    assert.equal(sh(work, 'rev-parse', 'HEAD'), head)
  })
})

describe('describePush', () => {
  it('lists the commits not on the remote branch', async () => {
    const { work } = fixture()
    commit(work, 'one')
    const tip = commit(work, 'two')
    const d = await describePush({ cwd: work, baseBranch: 'main', run: realRun })
    assert.equal(d.branch, 'main')
    assert.equal(d.sha, tip)
    assert.equal(d.hasUpstream, true)
    assert.equal(d.ahead, 2)
    assert.equal(d.commits.length, 2)
    assert.match(d.commits[0], /^[0-9a-f]{7,} two$/)
    assert.equal(d.isBase, true)
    assert.equal(d.canPush, true)
    assert.match(d.remoteUrl, /origin\.git$/)
  })

  it('a branch with no upstream: its commits not on origin/<baseBranch>', async () => {
    const { work } = fixture()
    sh(work, 'switch', '-q', '-c', 'ticket/ws-7')
    commit(work, 'ticket work')
    sh(work, 'switch', '-q', 'main')
    const d = await describePush({ cwd: work, branch: 'ticket/ws-7', baseBranch: 'main', run: realRun })
    assert.equal(d.branch, 'ticket/ws-7')
    assert.equal(d.hasUpstream, false)
    assert.equal(d.ahead, 1)
    assert.match(d.commits[0], /ticket work$/)
    assert.equal(d.isBase, false)
    assert.equal(d.canPush, true)
  })

  it('caps commits at 20 but counts them all', async () => {
    const { work } = fixture()
    for (let i = 0; i < 23; i++) commit(work, `c${i}`)
    const d = await describePush({ cwd: work, baseBranch: 'main', run: realRun })
    assert.equal(d.ahead, 23)
    assert.equal(d.commits.length, 20)
  })

  it('refuses when there is nothing to push', async () => {
    const { work } = fixture()
    const d = await describePush({ cwd: work, baseBranch: 'main', run: realRun })
    assert.equal(d.ahead, 0)
    assert.equal(d.canPush, false)
    assert.match(d.reason, /[Nn]othing to push/)
  })

  it('refuses on a detached HEAD when no branch is named', async () => {
    const { work } = fixture()
    commit(work, 'x')
    sh(work, 'switch', '-q', '--detach', 'HEAD')
    const d = await describePush({ cwd: work, baseBranch: 'main', run: realRun })
    assert.equal(d.canPush, false)
    assert.match(d.reason, /detached/)
  })

  it('refuses an unsafe branch name without passing it to git', async () => {
    const { work } = fixture()
    const { run, calls } = recordingRun()
    const d = await describePush({ cwd: work, branch: '--force', baseBranch: 'main', run })
    assert.equal(d.canPush, false)
    assert.match(d.reason, /unsafe|not a safe/)
    assert.equal(calls.some((call) => call.args.some((arg) => arg.includes('--force'))), false)
  })

  it('refuses a branch that does not exist', async () => {
    const { work } = fixture()
    const d = await describePush({ cwd: work, branch: 'nope', baseBranch: 'main', run: realRun })
    assert.equal(d.canPush, false)
    assert.match(d.reason, /nope/)
  })

  it('refuses when there is no origin remote', async () => {
    const { work } = fixture()
    commit(work, 'x')
    sh(work, 'remote', 'remove', 'origin')
    const d = await describePush({ cwd: work, baseBranch: 'main', run: realRun })
    assert.equal(d.remoteUrl, null)
    assert.equal(d.canPush, false)
    assert.match(d.reason, /origin/)
  })

  it('shows the remote without credentials, and the push URL when it differs', async () => {
    const { work } = fixture()
    commit(work, 'x')
    sh(work, 'remote', 'set-url', 'origin', 'https://user:token@github.com/x/y.git')
    let d = await describePush({ cwd: work, baseBranch: 'main', run: realRun })
    assert.equal(d.remoteUrl, 'https://github.com/x/y.git')
    sh(work, 'remote', 'set-url', 'origin', 'https://ghp_abcdef@github.com/x/y.git')
    d = await describePush({ cwd: work, baseBranch: 'main', run: realRun })
    assert.equal(d.remoteUrl, 'https://github.com/x/y.git')
    // A separate push address is refused outright now (review fix): it is one of the settings
    // that send a push somewhere other than where the repository appears to point.
    sh(work, 'config', 'remote.origin.pushurl', 'https://u:p@example.com/push.git')
    await assert.rejects(describePush({ cwd: work, baseBranch: 'main', run: realRun }), /git settings/)
    sh(work, 'config', '--unset', 'remote.origin.pushurl')
    sh(work, 'remote', 'set-url', 'origin', 'git@github.com:x/y.git')
    d = await describePush({ cwd: work, baseBranch: 'main', run: realRun })
    assert.equal(d.remoteUrl, 'git@github.com:x/y.git')
  })
})

describe('executePush', () => {
  const FORBIDDEN = /^(-f|--force.*|--all|--mirror|--tags|--follow-tags|--delete|-d|--prune|\+.*|.*:.*)$/

  it('pushes the branch so it really lands on the remote, and never forces', async () => {
    const { work, remoteSha } = fixture()
    const tip = commit(work, 'to push')
    const { run, calls } = recordingRun()
    const result = await executePush({ cwd: work, branch: 'main', expectedSha: tip, expectedRemote: remoteIdOf(work), run })
    assert.equal(result.ok, true, result.text)
    assert.equal(remoteSha('refs/heads/main'), tip)
    const push = calls.filter((call) => call.args[0] === 'push')
    assert.equal(push.length, 1)
    assert.equal(push[0].file, 'git')
    assert.equal(push[0].args.some((arg) => FORBIDDEN.test(arg)), false, push[0].args.join(' '))
    assert.deepEqual(push[0].args.slice(-2), ['origin', 'main'])
    assert.equal(push[0].args.includes('-u'), false)
    assert.match(result.text, /main -&gt; main/)
  })

  it('sets the upstream with -u for a branch that has none', async () => {
    const { work, remoteSha } = fixture()
    sh(work, 'switch', '-q', '-c', 'ticket/ws-7')
    const tip = commit(work, 'ticket work')
    const { run, calls } = recordingRun()
    const result = await executePush({ cwd: work, branch: 'ticket/ws-7', expectedSha: tip, expectedRemote: remoteIdOf(work), run })
    assert.equal(result.ok, true, result.text)
    assert.equal(remoteSha('refs/heads/ticket/ws-7'), tip)
    const push = calls.find((call) => call.args[0] === 'push')
    assert.ok(push.args.includes('-u'))
    assert.deepEqual(push.args.slice(-2), ['origin', 'ticket/ws-7'])
    assert.equal(push.args.some((arg) => FORBIDDEN.test(arg)), false)
    assert.equal(sh(work, 'rev-parse', '--abbrev-ref', 'ticket/ws-7@{upstream}'), 'origin/ticket/ws-7')
  })

  it('refuses when the branch tip is no longer the commit on the card', async () => {
    const { work, remoteSha } = fixture()
    const shown = commit(work, 'shown on the card')
    commit(work, 'added after')
    const before = remoteSha('refs/heads/main')
    const { run, calls } = recordingRun()
    const result = await executePush({ cwd: work, branch: 'main', expectedSha: shown, expectedRemote: remoteIdOf(work), run })
    assert.equal(result.ok, false)
    assert.match(result.text, /moved|no longer/)
    assert.equal(calls.some((call) => call.args[0] === 'push'), false)
    assert.equal(remoteSha('refs/heads/main'), before)
  })

  it('refuses an unsafe branch or malformed sha without running git at all', async () => {
    const run = async () => assert.fail('git must not run')
    for (const branch of ['--force', '-f', 'a..b', 'main --force', '+main', '', undefined]) {
      const result = await executePush({ cwd: '/repo', branch, expectedSha: SHA_A, expectedRemote: 'f'.repeat(16), run })
      assert.equal(result.ok, false, String(branch))
    }
    assert.equal((await executePush({ cwd: '/repo', branch: 'main', expectedSha: 'abc', expectedRemote: 'f'.repeat(16), run })).ok, false)
  })

  it('reports the remote refusing a non-fast-forward, and does not force it', async () => {
    const { work, other, remoteSha } = fixture()
    commit(other, 'theirs')
    sh(other, 'push', '-q', 'origin', 'main')
    const theirs = remoteSha('refs/heads/main')
    const ours = commit(work, 'ours')
    const result = await executePush({ cwd: work, branch: 'main', expectedSha: ours, expectedRemote: remoteIdOf(work), run: realRun })
    assert.equal(result.ok, false)
    assert.match(result.text, /rejected/)
    assert.equal(remoteSha('refs/heads/main'), theirs)
  })

  it('sends no tags, even when the repository asks to follow them', async () => {
    const { work, remoteSha } = fixture()
    const tip = commit(work, 'tagged')
    sh(work, 'tag', '-a', 'v1.0.0', '-m', 'release')
    sh(work, 'config', 'push.followTags', 'true')
    const result = await executePush({ cwd: work, branch: 'main', expectedSha: tip, expectedRemote: remoteIdOf(work), run: realRun })
    assert.equal(result.ok, true, result.text)
    assert.equal(remoteSha('refs/heads/main'), tip)
    assert.equal(remoteSha('refs/tags/v1.0.0'), null)
  })

  it('runs git with the desk secrets blanked and repository hooks off', async () => {
    const { root, work } = fixture()
    const marker = path.join(root, 'hook-ran')
    const hook = path.join(work, '.git', 'hooks', 'pre-push')
    fs.writeFileSync(hook, `#!/bin/sh\ntouch '${marker}'\n`)
    fs.chmodSync(hook, 0o755)
    const tip = commit(work, 'x')
    const saved = process.env.SLACK_BOT_TOKEN
    process.env.SLACK_BOT_TOKEN = 'xoxb-must-not-leak'
    try {
      const { run, calls } = recordingRun()
      const result = await executePush({ cwd: work, branch: 'main', expectedSha: tip, expectedRemote: remoteIdOf(work), run })
      assert.equal(result.ok, true, result.text)
      for (const call of calls) {
        assert.equal(call.options.env.SLACK_BOT_TOKEN, '')
        assert.equal(call.options.cwd, work)
      }
    } finally {
      if (saved === undefined) delete process.env.SLACK_BOT_TOKEN
      else process.env.SLACK_BOT_TOKEN = saved
    }
    assert.equal(fs.existsSync(marker), false, 'the repository hook ran')
    // Control: the same hook does run for an ordinary push, so the check above means something.
    commit(work, 'y')
    sh(work, 'push', '-q', 'origin', 'main')
    assert.equal(fs.existsSync(marker), true)
  })

  it('keeps credentials and markup in the remote answer out of Slack', async () => {
    const tip = SHA_A
    const run = async (file, args) => {
      if (args[0] === 'config') return { stdout: '', stderr: '' }
      if (args[0] === 'remote') return { stdout: 'https://github.com/x/y.git\n', stderr: '' }
      if (args[0] === 'rev-parse') return { stdout: `${tip}\n`, stderr: '' }
      if (args[0] === 'for-each-ref') return { stdout: `refs/heads/main\0refs/remotes/origin/main\n`, stderr: '' }
      if (args[0] === 'push') {
        return { stdout: '', stderr: 'To https://user:hunter2@github.com/x/y.git\n   1..2  main -> main <!channel> ```\n' }
      }
      throw new Error(`unexpected ${args.join(' ')}`)
    }
    const expectedRemote = crypto.createHash('sha256').update('https://github.com/x/y.git').digest('hex').slice(0, 16)
    const result = await executePush({ cwd: '/repo', branch: 'main', expectedSha: tip, expectedRemote, run })
    assert.equal(result.ok, true)
    assert.equal(result.text.includes('hunter2'), false)
    assert.equal(result.text.includes('<!channel>'), false)
    assert.equal(fenceCount(result.text), 2)
  })
})

describe('buildGitConfirmCard', () => {
  const project = { id: 'web', name: 'Window Shop', repoDir: '/home/leon/dev/web' }
  const pushDetails = (overrides = {}) => ({
    branch: 'ticket/ws-7',
    sha: SHA_A,
    remoteUrl: 'https://github.com/x/y.git',
    hasUpstream: false,
    ahead: 2,
    commits: ['aaaaaaa first change', 'bbbbbbb second change'],
    isBase: false,
    canPush: true,
    reason: '',
    ...overrides,
  })
  const allText = (card) =>
    JSON.stringify(card.blocks)
      .concat(card.text)
  const buttons = (card) => card.blocks.filter((block) => block.type === 'actions').flatMap((block) => block.elements)
  const mrkdwn = (card) =>
    card.blocks
      .flatMap((block) => [block.text, ...(block.elements ?? []), ...(block.fields ?? [])])
      .filter((part) => part && part.type === 'mrkdwn')
      .map((part) => part.text)

  it('an ordinary push: what will happen, primary button, no warning or dialog', () => {
    const value = encodeGitAction({ kind: 'push', projectId: 'web', branch: 'ticket/ws-7', sha: SHA_A })
    const card = buildGitConfirmCard({ kind: 'push', project, details: pushDetails(), value })
    const text = mrkdwn(card).join('\n')
    assert.match(text, /Window Shop/)
    assert.match(text, /\/home\/leon\/dev\/web/)
    assert.match(text, /ticket\/ws-7/)
    assert.match(text, /https:\/\/github\.com\/x\/y\.git/)
    assert.match(text, /2 commits/)
    assert.match(text, /first change/)
    assert.match(text, /second change/)
    assert.equal(/:warning:|base branch/i.test(text), false)
    const [confirm, cancel] = buttons(card)
    assert.equal(confirm.action_id, 'git_confirm')
    assert.equal(confirm.style, 'primary')
    assert.equal(confirm.confirm, undefined)
    assert.equal(confirm.value, value)
    assert.equal(cancel.action_id, 'git_cancel')
    assert.equal(cancel.value, value)
    assert.equal(cancel.style, undefined)
    assert.equal(typeof card.text, 'string')
  })

  it('a push of the base branch carries a warning, danger style and a confirm dialog', () => {
    const value = encodeGitAction({ kind: 'push', projectId: 'web', branch: 'main', sha: SHA_A })
    const card = buildGitConfirmCard({
      kind: 'push',
      project,
      details: pushDetails({ branch: 'main', isBase: true, hasUpstream: true }),
      value,
    })
    assert.match(mrkdwn(card).join('\n'), /:warning:.*base branch/i)
    const confirm = buttons(card).find((button) => button.action_id === 'git_confirm')
    assert.equal(confirm.style, 'danger')
    assert.equal(confirm.value, value)
    assert.equal(confirm.confirm.title.type, 'plain_text')
    assert.match(confirm.confirm.text.text, /main/)
    assert.equal(confirm.confirm.confirm.type, 'plain_text')
    assert.equal(confirm.confirm.deny.type, 'plain_text')
    assert.ok(confirm.confirm.title.text.length <= 100)
    assert.ok(confirm.confirm.text.text.length <= 300)
    assert.ok(buttons(card).some((button) => button.action_id === 'git_cancel' && button.value === value))
  })

  it('a pull: folder, branch, upstream, how many commits and which, and the uncommitted files', () => {
    const card = buildGitConfirmCard({
      kind: 'pull',
      project,
      details: {
        branch: 'main',
        upstream: 'origin/main',
        behind: 3,
        ahead: 0,
        dirtyFiles: ['a.txt'],
        incoming: ['ccccccc one', 'ddddddd two', 'eeeeeee three'],
        canPull: true,
        reason: '',
        sha: SHA_B,
      },
      value: 'v',
    })
    const text = mrkdwn(card).join('\n')
    assert.match(text, /\/home\/leon\/dev\/web/)
    assert.match(text, /origin\/main/)
    assert.match(text, /3 commits/)
    assert.match(text, /three/)
    assert.match(text, /1 uncommitted file/)
    assert.match(text, /--ff-only/)
    const confirm = buttons(card).find((button) => button.action_id === 'git_confirm')
    assert.equal(confirm.style, 'primary')
    assert.equal(confirm.value, 'v')
  })

  it('hostile commit subjects cannot ping, link or break out of their block', () => {
    const hostile = [
      'aaaaaaa <!channel> deploy now',
      'bbbbbbb ``` *bold* <@U123> break out',
      'ccccccc [click me](https://evil.example) <https://evil.example|safe link>',
      'ddddddd `inline` & <!here>',
    ]
    const card = buildGitConfirmCard({
      kind: 'push',
      project: { ...project, name: 'Evil <!everyone> ```' },
      details: pushDetails({ commits: hostile, ahead: 4 }),
      value: 'v',
    })
    const everything = allText(card)
    for (const forbidden of ['<!channel>', '<!here>', '<!everyone>', '<@U123>', '<https://evil']) {
      assert.equal(everything.includes(forbidden), false, forbidden)
    }
    for (const text of mrkdwn(card)) {
      assert.equal(fenceCount(text) % 2, 0, text)
      assert.ok(text.length <= 3000)
    }
    const fenced = mrkdwn(card).find((text) => text.includes('deploy now'))
    const inside = fenced.split('```')[1]
    for (const marker of ['deploy now', 'break out', 'click me', 'inline']) assert.ok(inside.includes(marker), marker)
  })

  it('stays inside Slack section limits with very long hostile subjects', () => {
    const commits = Array.from({ length: 20 }, (_, i) => `${String(i).padStart(7, '0')} ${'<'.repeat(400)}`)
    const card = buildGitConfirmCard({ kind: 'push', project, details: pushDetails({ commits, ahead: 30 }), value: 'v' })
    for (const text of mrkdwn(card)) {
      assert.ok(text.length <= 3000, String(text.length))
      assert.equal(fenceCount(text) % 2, 0)
    }
    assert.match(mrkdwn(card).join('\n'), /more/)
  })

  it('offers no confirm button when the action cannot run', () => {
    const card = buildGitConfirmCard({
      kind: 'push',
      project,
      details: pushDetails({ canPush: false, reason: 'Nothing to push <now>' }),
      value: 'v',
    })
    assert.equal(buttons(card).some((button) => button.action_id === 'git_confirm'), false)
    assert.match(mrkdwn(card).join('\n'), /Nothing to push &lt;now&gt;/)
  })

  it('refuses an unknown kind', () => {
    assert.throws(() => buildGitConfirmCard({ kind: 'merge', project, details: pushDetails(), value: 'v' }))
  })
})
