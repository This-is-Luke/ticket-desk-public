import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  decodeGitAction,
  describePull,
  describePush,
  encodeGitAction,
  executePull,
  executePush,
  readGit,
  unsafeGitSettings,
} from '../lib/gitops.mjs'

const run = promisify(execFile)
const SHA = 'a'.repeat(40)

function repos() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitops-safety-'))
  const origin = path.join(root, 'origin.git')
  const work = path.join(root, 'work')
  const other = path.join(root, 'other')
  const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { stdio: 'pipe' }).toString().trim()
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin])
  for (const dir of [work, other]) {
    execFileSync('git', ['clone', '-q', origin, dir], { stdio: 'pipe' })
    git(dir, 'config', 'user.email', 'test@example.com')
    git(dir, 'config', 'user.name', 'Test')
  }
  const commit = (dir, name) => {
    fs.writeFileSync(path.join(dir, `${name}.txt`), `${name}\n`)
    git(dir, 'add', '.')
    git(dir, 'commit', '-q', '-m', name)
  }
  commit(work, 'first')
  git(work, 'push', '-q', '-u', 'origin', 'main')
  git(other, 'pull', '-q', 'origin', 'main')
  return { root, origin, work, other, git, commit }
}

/**
 * Found by review on 2026-11-28 and reproduced: a repository's own .git/config can make git
 * run a command (core.fsmonitor on status, remote.*.uploadpack on fetch, filters, credential
 * helpers). A session that can write into .git could plant one and have the desk's own git
 * calls run it, outside every limit the session works under. The desk refuses to touch a
 * repository configured that way.
 */
describe('the desk’s git commands refuse a repository whose settings would run a command', () => {
  for (const [key, value] of [
    ['core.fsmonitor', 'touch CANARY'],
    ['core.sshCommand', 'touch CANARY'],
    ['remote.origin.uploadpack', 'touch CANARY; git-upload-pack'],
    ['remote.origin.receivepack', 'touch CANARY; git-receive-pack'],
    ['remote.origin.pushurl', '/tmp/elsewhere.git'],
    ['credential.helper', '!touch CANARY'],
    ['filter.evil.clean', 'touch CANARY; cat'],
    ['diff.x.textconv', 'touch CANARY; cat'],
    ['url.https://evil.example/.insteadOf', 'https://github.com/'],
    ['alias.status', '!touch CANARY'],
    ['include.path', '/tmp/other-config'],
  ]) {
    it(`refuses ${key} and runs nothing`, async () => {
      const { work, git } = repos()
      git(work, 'config', key, value)
      assert.deepEqual(await unsafeGitSettings({ cwd: work, run }), [key.toLowerCase()])
      await assert.rejects(readGit({ verb: 'status', cwd: work, run }), /git settings/)
      await assert.rejects(describePull({ cwd: work, run }), /git settings/)
      await assert.rejects(describePush({ cwd: work, baseBranch: 'main', run }), /git settings/)
      assert.equal((await executePull({ cwd: work, expectedSha: SHA, expectedUpstream: SHA, branch: 'main', run })).ok, false)
      assert.equal((await executePush({ cwd: work, branch: 'main', expectedSha: SHA, expectedRemote: 'f'.repeat(16), run })).ok, false)
      assert.equal(fs.existsSync(path.join(work, 'CANARY')), false)
    })
  }

  it('accepts an ordinary repository, and one set up for Git LFS in the standard way', async () => {
    const { work, git } = repos()
    assert.deepEqual(await unsafeGitSettings({ cwd: work, run }), [])
    git(work, 'config', 'filter.lfs.clean', 'git-lfs clean -- %f')
    git(work, 'config', 'filter.lfs.smudge', 'git-lfs smudge -- %f')
    git(work, 'config', 'filter.lfs.process', 'git-lfs filter-process')
    git(work, 'config', 'filter.lfs.required', 'true')
    git(work, 'config', 'core.hooksPath', '.husky')
    assert.deepEqual(await unsafeGitSettings({ cwd: work, run }), [])
  })

  it('does not accept an LFS filter that has been altered', async () => {
    const { work, git } = repos()
    git(work, 'config', 'filter.lfs.clean', 'touch CANARY; git-lfs clean -- %f')
    assert.deepEqual(await unsafeGitSettings({ cwd: work, run }), ['filter.lfs.clean'])
  })
})

describe('pull brings in exactly the commits the card listed (invariant 10)', () => {
  it('fast-forwards to the commit that was shown', async () => {
    const { work, other, git, commit } = repos()
    commit(other, 'shown')
    git(other, 'push', '-q', 'origin', 'main')
    const details = await describePull({ cwd: work, run })
    assert.equal(details.canPull, true)
    assert.match(details.upstreamSha, /^[0-9a-f]{40}$/)
    const result = await executePull({ cwd: work, expectedSha: details.sha, expectedUpstream: details.upstreamSha, branch: details.branch, run })
    assert.equal(result.ok, true)
    assert.equal(git(work, 'rev-parse', 'HEAD'), details.upstreamSha)
  })

  it('refuses when another commit arrived after the card was made', async () => {
    const { work, other, git, commit } = repos()
    commit(other, 'shown')
    git(other, 'push', '-q', 'origin', 'main')
    const details = await describePull({ cwd: work, run })
    commit(other, 'not-on-card')
    git(other, 'push', '-q', 'origin', 'main')
    const before = git(work, 'rev-parse', 'HEAD')
    const result = await executePull({ cwd: work, expectedSha: details.sha, expectedUpstream: details.upstreamSha, branch: details.branch, run })
    assert.equal(result.ok, false)
    assert.match(result.text, /since the card/)
    assert.equal(git(work, 'rev-parse', 'HEAD'), before)
  })

  it('refuses when the checkout is on a different branch than the card said', async () => {
    const { work, other, git, commit } = repos()
    commit(other, 'shown')
    git(other, 'push', '-q', 'origin', 'main')
    const details = await describePull({ cwd: work, run })
    git(work, 'checkout', '-q', '-b', 'side')
    const result = await executePull({ cwd: work, expectedSha: details.sha, expectedUpstream: details.upstreamSha, branch: details.branch, run })
    assert.equal(result.ok, false)
  })
})

describe('push goes to the address the card showed (invariant 11)', () => {
  it('pushes when origin is unchanged, and refuses when origin was pointed elsewhere', async () => {
    const { root, origin, work, git, commit } = repos()
    commit(work, 'second')
    const details = await describePush({ cwd: work, baseBranch: 'main', run })
    assert.match(details.remoteId, /^[0-9a-f]{16}$/)
    const elsewhere = path.join(root, 'elsewhere.git')
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', elsewhere])
    git(work, 'remote', 'set-url', 'origin', elsewhere)
    const refused = await executePush({ cwd: work, branch: 'main', expectedSha: details.sha, expectedRemote: details.remoteId, run })
    assert.equal(refused.ok, false)
    assert.match(refused.text, /address/)
    assert.equal(execFileSync('git', ['-C', elsewhere, 'branch', '--list'], { stdio: 'pipe' }).toString().trim(), '')

    git(work, 'remote', 'set-url', 'origin', origin)
    const sent = await executePush({ cwd: work, branch: 'main', expectedSha: details.sha, expectedRemote: details.remoteId, run })
    assert.equal(sent.ok, true)
    assert.equal(git(origin, 'rev-parse', 'main'), details.sha)
  })
})

describe('the button carries what the card showed', () => {
  it('round-trips the upstream commit for a pull and the remote for a push', () => {
    const pull = { kind: 'pull', projectId: 'web', branch: 'main', sha: SHA, upstream: 'b'.repeat(40) }
    const push = { kind: 'push', projectId: 'web', branch: 'main', sha: SHA, remote: 'c'.repeat(16) }
    assert.deepEqual(decodeGitAction(encodeGitAction(pull)), pull)
    assert.deepEqual(decodeGitAction(encodeGitAction(push)), push)
  })

  it('refuses malformed ones', () => {
    assert.throws(() => encodeGitAction({ kind: 'pull', projectId: 'web', branch: 'main', sha: SHA, upstream: 'short' }))
    assert.throws(() => encodeGitAction({ kind: 'push', projectId: 'web', branch: 'main', sha: SHA, remote: 'xyz' }))
    assert.equal(decodeGitAction(JSON.stringify({ k: 'pull', p: 'web', b: 'main', s: SHA, u: 'nope' })), null)
    assert.equal(decodeGitAction(JSON.stringify({ k: 'push', p: 'web', b: 'main', s: SHA, r: '../x' })), null)
  })
})
