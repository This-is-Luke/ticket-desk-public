/**
 * The health check for a project's cloud access. Written before the code it tests.
 *
 * The point of this check is that the deny list is only defence in depth: what a read-only
 * session can really do is decided by the role its profile assumes. So the check asks AWS who
 * the profile is, and a project that says read-only while its role says otherwise is a failure,
 * not a note. An admin project passes, with the fact said out loud.
 */

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { checkAws, formatCheck, runDoctor } from '../lib/doctor.mjs'

/** A runner shaped like the CLI's: it reports an exit code instead of throwing on one. */
const okRun = (answers) => {
  const calls = []
  const impl = async (file, args = [], options = {}) => {
    calls.push({ file, args, options })
    const key = [file, ...args].join(' ')
    const answer = answers[key]
    if (!answer) throw new Error(`command not found: ${file}`)
    return { code: answer.code ?? 0, stdout: answer.stdout ?? '', stderr: answer.stderr ?? '' }
  }
  impl.calls = calls
  return impl
}

const IDENTITY = 'aws sts get-caller-identity --profile acme-dev-ro --output json'
const ADMIN_IDENTITY = 'aws sts get-caller-identity --profile acme-admin --output json'

const arn = (role, profile = 'acme-dev-ro') =>
  JSON.stringify({ UserId: 'AROAEXAMPLE:desk', Account: '123456789012', Arn: `arn:aws:sts::123456789012:assumed-role/${role}/${profile}` })

const project = (aws) => ({ id: 'acme', name: 'Acme', repoDir: '/abs/repo', mode: 'in-place', ...(aws ? { aws } : {}) })

describe('doctor: cloud access', () => {
  it('checks nothing for a project that asked for no cloud access', async () => {
    const run = okRun({})
    assert.deepEqual(await checkAws(project(null), { run }), [])
    assert.deepEqual(run.calls, [])
  })

  it('asks AWS who the profile is, with arguments and no shell', async () => {
    const run = okRun({ [IDENTITY]: { stdout: arn('acme-dev-ro') } })
    await checkAws(project({ profile: 'acme-dev-ro', access: 'read-only' }), { run })
    assert.equal(run.calls.length, 1)
    assert.equal(run.calls[0].file, 'aws')
    assert.deepEqual(run.calls[0].args, ['sts', 'get-caller-identity', '--profile', 'acme-dev-ro', '--output', 'json'])
  })

  it('asks it as the profile, not as whatever credentials the desk itself holds', async () => {
    const run = okRun({ [IDENTITY]: { stdout: arn('acme-dev-ro') } })
    await checkAws(project({ profile: 'acme-dev-ro', access: 'read-only' }), {
      run,
      env: { PATH: '/bin', HOME: '/home/kira', AWS_SECRET_ACCESS_KEY: 'desk-secret' },
    })
    assert.equal('AWS_SECRET_ACCESS_KEY' in run.calls[0].options.env, false)
    assert.equal(run.calls[0].options.env.HOME, '/home/kira')
  })

  it('fails with the exact command to type when the login has expired', async () => {
    const run = okRun({ [IDENTITY]: { code: 255, stderr: 'Error loading SSO Token: Token has expired' } })
    const [check] = await checkAws(project({ profile: 'acme-dev-ro', access: 'read-only' }), { run })
    assert.equal(check.ok, false)
    assert.match(check.detail, /acme-dev-ro/)
    assert.equal(check.fix, 'run: aws sso login --profile acme-dev-ro')
  })

  it('fails the same way when the aws command is not installed at all', async () => {
    const [check] = await checkAws(project({ profile: 'acme-dev-ro', access: 'read-only' }), { run: okRun({}) })
    assert.equal(check.ok, false)
    assert.match(check.fix ?? '', /aws/)
  })

  it('passes a read-only project whose role reads as read-only, and names the role', async () => {
    const run = okRun({ [IDENTITY]: { stdout: arn('acme-dev-ro') } })
    const [check] = await checkAws(project({ profile: 'acme-dev-ro', access: 'read-only' }), { run })
    assert.equal(check.ok, true)
    assert.equal(check.warn, undefined)
    assert.match(check.detail, /acme-dev-ro/)
  })

  it('fails a read-only project whose role is not a read-only one', async () => {
    const run = okRun({ [IDENTITY]: { stdout: arn('AcmeAdministratorAccess') } })
    const [check] = await checkAws(project({ profile: 'acme-dev-ro', access: 'read-only' }), { run })
    assert.equal(check.ok, false)
    assert.match(check.detail, /AcmeAdministratorAccess/)
    assert.match(check.detail, /read-only/)
    assert.match(check.fix, /read-only/)
  })

  it('accepts the other spellings of a read-only role', async () => {
    for (const role of ['AcmeReadOnly', 'acme-read-only', 'ViewOnlyAccess', 'SecurityAudit']) {
      const run = okRun({ [IDENTITY]: { stdout: arn(role) } })
      const [check] = await checkAws(project({ profile: 'acme-dev-ro', access: 'read-only' }), { run })
      assert.equal(check.ok, true, role)
    }
  })

  it('warns an admin project that its sessions hold credentials that can change things', async () => {
    const run = okRun({ [ADMIN_IDENTITY]: { stdout: arn('AcmeAdmin', 'acme-admin') } })
    const [check] = await checkAws(project({ profile: 'acme-admin', access: 'admin' }), { run })
    assert.equal(check.ok, true)
    assert.equal(check.warn, true)
    assert.match(check.detail, /admin/i)
  })

  it('fails when the answer cannot be read, rather than reporting a clean bill of health', async () => {
    const run = okRun({ [IDENTITY]: { stdout: '<html>proxy says no</html>' } })
    const [check] = await checkAws(project({ profile: 'acme-dev-ro', access: 'read-only' }), { run })
    assert.equal(check.ok, false)
  })

  it('reads as its own line, with a verdict of its own', () => {
    const text = formatCheck({ name: 'project acme cloud access', ok: true, warn: true, detail: 'sessions hold admin credentials' })
    assert.match(text, /^warn project acme cloud access: sessions hold admin credentials$/)
  })
})

describe('doctor: the whole run reports cloud access too', () => {
  it('includes the check for each project that has a profile', async () => {
    const result = await runDoctor({
      config: {
        envFile: '/cfg/env',
        stateDir: '/state',
        projects: [project({ profile: 'acme-dev-ro', access: 'read-only' })],
      },
      nodeVersion: 'v22.14.0',
      run: okRun({ [IDENTITY]: { stdout: arn('acme-dev-ro') } }),
      statImpl: { statSync: () => ({ mode: 0o600 }), readFileSync: () => JSON.stringify({ pid: 1 }) },
      fetchImpl: async () => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => ({ ok: false }) }),
      detectPlatform: () => 'linux',
      isAlive: () => true,
      print: () => {},
    })
    const cloud = result.checks.find((check) => check.name.includes('cloud access'))
    assert.ok(cloud, 'the run must report cloud access')
    assert.equal(cloud.ok, true)
  })
})
