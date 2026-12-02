/**
 * Per-project cloud access: what projects.json may say, what a session's environment holds,
 * what its permissions allow and refuse, what its rules tell it, and what the desk checks
 * before it starts one.
 *
 * Written before the code it tests. Every case here is a thing that must be true for a session
 * to be given a cloud profile at all: the desk's own credentials never reach it, the profile it
 * is given cannot be swapped for another, and nothing that deploys is reachable at either
 * access level.
 */

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { PROFILE_NAMES, AWS_DENY, BASE_DENY, buildSessionSettings } from '../lib/profile.mjs'
import { validateProjects } from '../lib/projects.mjs'
import { sessionEnv } from '../lib/claude-runner.mjs'
import { AWS_ENV_KEYS, cloudCheckDue, cloudReadiness, loginHint, looksReadOnly, roleFromArn } from '../lib/cloud.mjs'
import { SESSION_RULES, buildSessionRules } from '../lib/prompt.mjs'

/** A project that passes every rule; each test adds or spoils exactly one thing. */
function base(overrides = {}) {
  return {
    id: 'acme',
    name: 'Acme',
    channelId: 'C0123ABCD',
    repoDir: '/abs/repo',
    mode: 'worktree',
    worktreeRoot: '/abs/trees',
    intake: { kind: 'none' },
    profile: 'generic',
    ...overrides,
  }
}

const one = (overrides) => validateProjects([base(overrides)], { profileNames: PROFILE_NAMES })[0]

describe('cloud access: what projects.json may say', () => {
  it('leaves a project with no aws block exactly as it was', () => {
    assert.equal(one({}).aws, undefined)
  })

  it('takes a profile, an access level, a region and whether it is required', () => {
    const project = one({ aws: { profile: 'acme-dev-ro', access: 'read-only', region: 'eu-west-1', required: true } })
    assert.deepEqual(project.aws, { profile: 'acme-dev-ro', access: 'read-only', region: 'eu-west-1', required: true })
  })

  it('does not require cloud access unless the project says so', () => {
    assert.equal(one({ aws: { profile: 'acme-dev-ro', access: 'read-only' } }).aws.required, false)
  })

  it('leaves the region out when none is given, rather than guessing one', () => {
    assert.equal('region' in one({ aws: { profile: 'acme-dev-ro', access: 'admin' } }).aws, false)
  })

  for (const profile of ['Acme-Dev', 'acme dev', '-acme', 'acme/dev', '', 'a'.repeat(65), 'acme$dev']) {
    it(`refuses the profile name ${JSON.stringify(profile)}`, () => {
      assert.throws(() => one({ aws: { profile, access: 'read-only' } }), /aws\.profile/)
    })
  }

  for (const access of ['readonly', 'read only', 'ADMIN', undefined, true]) {
    it(`refuses the access level ${JSON.stringify(access)}`, () => {
      assert.throws(() => one({ aws: { profile: 'acme-dev-ro', access } }), /aws\.access/)
    })
  }

  for (const region of ['EU-WEST-1', 'eu_west_1', 'eu-west', 'eu-west-1a', ' eu-west-1']) {
    it(`refuses the region ${JSON.stringify(region)}`, () => {
      assert.throws(() => one({ aws: { profile: 'acme-dev-ro', access: 'admin', region } }), /aws\.region/)
    })
  }

  it('takes the regions AWS really has', () => {
    for (const region of ['eu-west-1', 'us-east-2', 'us-gov-west-1', 'ap-southeast-3']) {
      assert.equal(one({ aws: { profile: 'acme-dev-ro', access: 'admin', region } }).aws.region, region)
    }
  })

  it('refuses an unknown key inside aws, so a typo cannot quietly change the access level', () => {
    assert.throws(
      () => one({ aws: { profile: 'acme-dev-ro', access: 'read-only', acess: 'admin' } }),
      /unknown key "acess"/
    )
  })

  it('refuses anything that is not an object, and a required that is not true or false', () => {
    assert.throws(() => one({ aws: 'acme-dev-ro' }), /aws must be an object/)
    assert.throws(() => one({ aws: [] }), /aws must be an object/)
    assert.throws(() => one({ aws: { profile: 'acme-dev-ro', access: 'admin', required: 'yes' } }), /aws\.required/)
  })

  it('names the project in every refusal', () => {
    assert.throws(() => one({ aws: { profile: 'ACME', access: 'read-only' } }), /project "acme"/)
  })
})

describe('cloud access: the environment a session is started with', () => {
  const desk = {
    PATH: '/bin',
    AWS_ACCESS_KEY_ID: 'AKIADESKDESKDESKDESK',
    AWS_SECRET_ACCESS_KEY: 'desk-secret',
    AWS_SESSION_TOKEN: 'desk-token',
    AWS_PROFILE: 'desk-own-profile',
    AWS_DEFAULT_PROFILE: 'desk-own-profile',
    AWS_REGION: 'us-east-1',
    AWS_DEFAULT_REGION: 'us-east-1',
  }

  it('strips every credential the desk itself inherited, project or no project', () => {
    for (const project of [{ id: 'acme' }, { id: 'acme', aws: { profile: 'acme-dev-ro', access: 'read-only' } }]) {
      const env = sessionEnv({}, project, desk)
      for (const key of ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_DEFAULT_PROFILE']) {
        assert.equal(key in env, false, `${key} must not reach a session of ${JSON.stringify(project.aws ?? null)}`)
      }
      assert.equal(env.PATH, '/bin')
    }
  })

  it('gives a session with no cloud access no profile at all', () => {
    const env = sessionEnv({}, { id: 'acme' }, desk)
    assert.equal('AWS_PROFILE' in env, false)
    assert.equal('AWS_REGION' in env, false)
  })

  it('names the project profile, and the region when the project gives one', () => {
    const env = sessionEnv({}, { id: 'acme', aws: { profile: 'acme-dev-ro', access: 'read-only', region: 'eu-west-1' } }, desk)
    assert.equal(env.AWS_PROFILE, 'acme-dev-ro')
    assert.equal(env.AWS_REGION, 'eu-west-1')
  })

  it('does not pass on the desk’s own region when the project names none', () => {
    const env = sessionEnv({}, { id: 'acme', aws: { profile: 'acme-dev-ro', access: 'admin' } }, desk)
    assert.equal(env.AWS_PROFILE, 'acme-dev-ro')
    assert.equal('AWS_REGION' in env, false)
    assert.equal('AWS_DEFAULT_REGION' in env, false)
  })

  it('keeps naming the project and the projects file, as it did before', () => {
    const env = sessionEnv({ projectsFile: '/cfg/projects.json' }, { id: 'acme' }, desk)
    assert.equal(env.TICKET_DESK_PROJECT, 'acme')
    assert.equal(env.TICKET_PROJECTS_FILE, '/cfg/projects.json')
  })

  it('lists every name a credential or a profile choice travels under', () => {
    for (const key of ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_PROFILE', 'AWS_DEFAULT_PROFILE']) {
      assert.ok(AWS_ENV_KEYS.includes(key), key)
    }
  })

  it('lists the other ways credentials reach a process, not only the static keys', () => {
    // The static key pair is one source of credentials among several. An AWS SDK will also take
    // an identity from a container credential endpoint, from a web identity token file, or from
    // a credentials file the environment points it at — so leaving those names in place would
    // hand a session the owner's own identity by another door, which is the whole of what
    // invariant 5 says must not happen.
    const shell = {
      PATH: '/bin',
      AWS_SECURITY_TOKEN: 'older-name-for-the-session-token',
      AWS_CONTAINER_CREDENTIALS_FULL_URI: 'http://127.0.0.1:1338/creds',
      AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: '/creds',
      AWS_CONTAINER_AUTHORIZATION_TOKEN: 'container-token',
      AWS_ROLE_ARN: 'arn:aws:iam::000000000000:role/OwnerOwnRole',
      AWS_WEB_IDENTITY_TOKEN_FILE: '/run/secrets/web-identity',
      AWS_SHARED_CREDENTIALS_FILE: '/home/kira/secrets/credentials',
      AWS_CONFIG_FILE: '/home/kira/secrets/config',
    }
    const names = Object.keys(shell).filter((key) => key !== 'PATH')
    for (const key of names) assert.ok(AWS_ENV_KEYS.includes(key), key)
    for (const project of [{ id: 'acme' }, { id: 'acme', aws: { profile: 'acme-dev-ro', access: 'read-only' } }]) {
      const env = sessionEnv({}, project, shell)
      for (const key of names) {
        assert.equal(key in env, false, `${key} must not reach a session of ${JSON.stringify(project.aws ?? null)}`)
      }
      assert.equal(env.PATH, '/bin')
    }
  })
})

describe('cloud access: what a session with a profile may run', () => {
  const project = (access) => base({ profile: 'generic', aws: { profile: 'acme-dev-ro', access } })

  it('leaves a project without cloud access refusing the aws command outright', () => {
    const { permissions } = buildSessionSettings(base({}))
    assert.ok(permissions.deny.includes('Bash(aws:*)'))
    assert.equal(permissions.allow.some((rule) => rule.includes('aws')), false)
  })

  it('still refuses the aws command for every project that has not asked for it', () => {
    assert.ok(BASE_DENY.includes('Bash(aws:*)'))
  })

  for (const access of ['read-only', 'admin']) {
    it(`allows the aws command for a ${access} project, and only for that project`, () => {
      const { permissions, rejected } = buildSessionSettings(project(access))
      assert.ok(permissions.allow.includes('Bash(aws:*)'))
      assert.equal(permissions.deny.includes('Bash(aws:*)'), false)
      assert.deepEqual(rejected, [])
    })

    it(`keeps every deploy and infrastructure command refused for a ${access} project`, () => {
      const { permissions } = buildSessionSettings(project(access))
      for (const rule of [
        'Bash(cdk:*)',
        'Bash(npx cdk:*)',
        'Bash(pnpm exec cdk:*)',
        'Bash(aws cloudformation deploy:*)',
        'Bash(aws cloudformation create-stack:*)',
        'Bash(aws cloudformation update-stack:*)',
        'Bash(aws cloudformation delete-stack:*)',
        'Bash(aws cloudformation execute-change-set:*)',
        'Bash(aws lambda update-function-code:*)',
        'Bash(aws lambda update-function-configuration:*)',
        'Bash(terraform apply:*)',
        'Bash(terraform destroy:*)',
        'Bash(sam deploy:*)',
        'Bash(aws sso login:*)',
        'Bash(aws configure:*)',
      ]) {
        assert.ok(permissions.deny.includes(rule), `${access} must still deny ${rule}`)
      }
    })

    it(`refuses a profile or a region named on the command line for a ${access} project`, () => {
      const { permissions } = buildSessionSettings(project(access))
      for (const rule of ['Bash(aws * --profile*)', 'Bash(aws * --region*)', 'Bash(aws --profile*)', 'Bash(aws --region*)']) {
        assert.ok(permissions.deny.includes(rule), `${access} must still deny ${rule}`)
      }
    })

    it(`refuses the aws forms that write a local file for a ${access} project`, () => {
      // The role a profile assumes bounds what a session can do in the cloud. It says nothing
      // about where the command puts the bytes it downloads: `aws s3 cp s3://… ~/.claude/…`
      // needs no cloud write permission at all and would walk round every Write(…) refusal in
      // the shared deny list, including the files that decide what the next session runs.
      const { permissions } = buildSessionSettings(project(access))
      for (const rule of [
        'Bash(aws s3 cp:*)',
        'Bash(aws s3 sync:*)',
        'Bash(aws s3 mv:*)',
        'Bash(aws s3api get-object:*)',
        'Bash(aws *file://*)',
        'Bash(aws *--outfile*)',
      ]) {
        assert.ok(permissions.deny.includes(rule), `${access} must still deny ${rule}`)
      }
    })

    it(`takes nothing else out of the shared deny list for a ${access} project`, () => {
      const { permissions } = buildSessionSettings(project(access))
      const missing = BASE_DENY.filter((rule) => rule !== 'Bash(aws:*)' && !permissions.deny.includes(rule))
      assert.deepEqual(missing, [])
    })
  }

  it('holds every one of those entries whatever a project says, so the list is one constant', () => {
    for (const rule of AWS_DENY) assert.ok(BASE_DENY.includes(rule), `BASE_DENY must include ${rule}`)
  })

  it('still rejects a project allow entry that reaches a deploy', () => {
    const asked = ['Bash(aws cloudformation deploy)', 'Bash(cdk deploy)', 'Bash(terraform apply)']
    const { permissions, rejected } = buildSessionSettings(base({ aws: { profile: 'acme-dev-ro', access: 'admin' }, allow: asked }))
    for (const entry of asked) assert.equal(permissions.allow.includes(entry), false, entry)
    assert.deepEqual(rejected, asked)
  })
})

describe('cloud access: what the session is told', () => {
  it('says nothing about cloud access to a project that has none', () => {
    const rules = buildSessionRules({ project: { id: 'acme', name: 'Acme', mode: 'worktree' } })
    assert.match(rules, /never touch AWS or any live system/)
    assert.equal(/read-only cloud access/.test(rules), false)
  })

  it('leaves the single-project desk’s rules word for word as they were', () => {
    assert.match(SESSION_RULES, /never touch AWS or any live system/)
    assert.equal(/cloud access/.test(SESSION_RULES), false)
  })

  it('tells a read-only project it may read the cloud and must not attempt a change', () => {
    const rules = buildSessionRules({
      project: { id: 'acme', name: 'Acme', mode: 'worktree', aws: { profile: 'acme-dev-ro', access: 'read-only' } },
    })
    assert.match(rules, /read-only cloud access/)
    assert.match(rules, /never attempt a change/)
    assert.match(rules, /Never deploy/)
  })

  it('tells an admin project that a cloud change needs the approver’s say-so in the thread', () => {
    const rules = buildSessionRules({
      project: { id: 'acme', name: 'Acme', mode: 'worktree', aws: { profile: 'acme-admin', access: 'admin' } },
    })
    assert.match(rules, /that exact change in this thread/)
    assert.match(rules, /Never deploy/)
  })

  it('tells a direct session and a workspace session the same thing', () => {
    for (const extra of [{ direct: true }, {}]) {
      const rules = buildSessionRules({
        project: {
          id: 'acme',
          name: 'Acme',
          mode: 'workspace',
          repoDir: '/abs/repo',
          baseBranch: 'main',
          aws: { profile: 'acme-dev-ro', access: 'read-only' },
        },
        ...extra,
      })
      assert.match(rules, /read-only cloud access/)
    }
  })
})

describe('cloud access: how the daemon uses the check', () => {
  // A guard on the wiring rather than on the decision, which is tested on its own below: the
  // check has to happen before anything is made, and a refusal has to end the turn there.
  const source = readFileSync(new URL('../daemon.mjs', import.meta.url), 'utf8')

  it('asks before it makes a workspace, so a refusal leaves nothing behind', () => {
    const asked = source.indexOf('cloudReadiness(')
    const made = source.indexOf('await prepareWorkspace(project, name)')
    assert.ok(asked > 0, 'the daemon must ask whether cloud access is usable')
    assert.ok(made > 0)
    assert.ok(asked < made, 'it must ask before the workspace is made')
  })

  it('stops the turn when the project requires cloud access and it is not there', () => {
    assert.match(source, /if \(ready\.refuse\) \{\s*await tell\([^)]*ready\.message\)\s*return/)
  })

  it('asks on any first turn, not only on the turn that creates the session', () => {
    // A fresh attempt after QA failed the task is created in lib/qa-failed.mjs and then started,
    // so the turn that runs it finds a session already stored. A question asked only while a
    // session is being created would never be asked for that attempt at all: the project that
    // is meant to refuse to start would start, and a fail-open project would lose its line.
    assert.equal((source.match(/cloudReadiness\(/g) ?? []).length, 1, 'one place asks the question')
    assert.match(source, /if \(cloudCheckDue\(session\)\) \{/)
    const creation = source.indexOf('if (!session) {')
    const gate = source.indexOf('if (cloudCheckDue(session)) {')
    assert.ok(creation > 0 && gate > creation, 'the gate follows the branch that creates a session')
    assert.equal(
      source.slice(creation, gate).includes('cloudReadiness('),
      false,
      'the question must not sit inside the branch that only runs when a session is created'
    )
  })

  it('knows which turns the question is due on', () => {
    // A turn with no session yet, and a stored session that has never had a turn — a fresh
    // attempt waiting on its Start button, or a thread reopened before anything ran.
    assert.equal(cloudCheckDue(null), true)
    assert.equal(cloudCheckDue(undefined), true)
    assert.equal(cloudCheckDue({ identifier: 'PROJ-12', started: false }), true)
    assert.equal(cloudCheckDue({ identifier: 'PROJ-12', attempt: 2, started: false }), true)
    // A session that has already run: the answer was given on its first turn and the line that
    // goes with it has been said once, which is where it belongs.
    assert.equal(cloudCheckDue({ identifier: 'PROJ-12', started: true }), false)
  })
})

describe('cloud access: reading an identity', () => {
  it('finds the role in an assumed-role arn', () => {
    assert.equal(roleFromArn('arn:aws:sts::123456789012:assumed-role/acme-dev-ro/desk-session'), 'acme-dev-ro')
    assert.equal(roleFromArn('arn:aws:iam::123456789012:user/kira'), 'kira')
    assert.equal(roleFromArn(''), '')
  })

  it('knows which role names say read-only', () => {
    for (const role of ['acme-dev-ro', 'AcmeReadOnly', 'acme-read-only', 'ViewOnlyAccess', 'SecurityAudit', 'acme-readonly']) {
      assert.equal(looksReadOnly(role), true, role)
    }
    for (const role of ['acme-admin', 'AdministratorAccess', 'acme-robot', 'PowerUserAccess', '']) {
      assert.equal(looksReadOnly(role), false, role)
    }
  })

  it('says how to log in again, in the words that are typed', () => {
    assert.equal(loginHint('acme-dev-ro'), 'run: aws sso login --profile acme-dev-ro')
  })
})

describe('cloud access: the check before a session starts', () => {
  const project = (aws) => ({ id: 'acme', name: 'Acme', ...(aws ? { aws } : {}) })
  const identity = { Arn: 'arn:aws:sts::123456789012:assumed-role/acme-dev-ro/desk' }

  /** A runner shaped like a promisified execFile: it rejects on a non-zero exit. */
  function runner({ stdout = '', fails = '' } = {}) {
    const calls = []
    const impl = async (file, args, options) => {
      calls.push({ file, args, options })
      if (fails) {
        const error = new Error(fails)
        error.stderr = fails
        throw error
      }
      return { stdout, stderr: '' }
    }
    impl.calls = calls
    return impl
  }

  it('asks nothing of a project with no cloud access', async () => {
    const run = runner({})
    const ready = await cloudReadiness({ project: project(null), run })
    assert.equal(ready.needed, false)
    assert.equal(ready.ok, true)
    assert.equal(ready.refuse, false)
    assert.equal(ready.message, '')
    assert.deepEqual(run.calls, [])
  })

  it('asks the profile who it is, as arguments and never as a shell string', async () => {
    const run = runner({ stdout: JSON.stringify(identity) })
    const ready = await cloudReadiness({ project: project({ profile: 'acme-dev-ro', access: 'read-only' }), run })
    assert.equal(ready.ok, true)
    assert.equal(ready.message, '')
    assert.deepEqual(run.calls[0].file, 'aws')
    assert.deepEqual(run.calls[0].args, ['sts', 'get-caller-identity', '--profile', 'acme-dev-ro', '--output', 'json'])
    assert.equal(typeof run.calls[0].options.timeout, 'number')
  })

  it('refuses to start a project that requires cloud access when the login has expired', async () => {
    const run = runner({ fails: 'Error loading SSO Token: Token for acme-dev-ro does not exist' })
    const ready = await cloudReadiness({
      project: project({ profile: 'acme-dev-ro', access: 'read-only', required: true }),
      run,
    })
    assert.equal(ready.ok, false)
    assert.equal(ready.refuse, true)
    assert.match(ready.message, /run: aws sso login --profile acme-dev-ro/)
  })

  it('starts a project that does not require it, with one line saying what is missing', async () => {
    const run = runner({ fails: 'ExpiredToken' })
    const ready = await cloudReadiness({
      project: project({ profile: 'acme-dev-ro', access: 'read-only', required: false }),
      run,
    })
    assert.equal(ready.ok, false)
    assert.equal(ready.refuse, false)
    assert.match(ready.message, /run: aws sso login --profile acme-dev-ro/)
    assert.equal(ready.message.split('\n').length, 1)
  })

  it('treats a missing aws command the same way, and never throws', async () => {
    const missing = async () => {
      const error = new Error('spawn aws ENOENT')
      error.code = 'ENOENT'
      throw error
    }
    const required = await cloudReadiness({ project: project({ profile: 'acme-dev-ro', access: 'admin', required: true }), run: missing })
    assert.equal(required.refuse, true)
    const optional = await cloudReadiness({ project: project({ profile: 'acme-dev-ro', access: 'admin' }), run: missing })
    assert.equal(optional.refuse, false)
    assert.equal(optional.ok, false)
  })

  it('treats an answer it cannot read as not logged in, rather than as a pass', async () => {
    const ready = await cloudReadiness({
      project: project({ profile: 'acme-dev-ro', access: 'read-only', required: true }),
      run: runner({ stdout: 'not json' }),
    })
    assert.equal(ready.ok, false)
    assert.equal(ready.refuse, true)
  })

  it('asks with the desk’s own credentials taken out, so it answers for the profile', async () => {
    // The AWS CLI reads credentials from the environment ahead of the profile's own, so a check
    // run with the desk's credentials in the environment could pass as the owner while the
    // session — which has them stripped — would be somebody else entirely. The check is asked
    // in the same environment the session gets.
    const run = runner({ stdout: JSON.stringify(identity) })
    await cloudReadiness({
      project: project({ profile: 'acme-dev-ro', access: 'read-only' }),
      run,
      env: { PATH: '/bin', HOME: '/home/kira', AWS_ACCESS_KEY_ID: 'AKIADESKDESKDESKDESK', AWS_PROFILE: 'desk-own' },
    })
    const env = run.calls[0].options.env
    assert.equal('AWS_ACCESS_KEY_ID' in env, false)
    assert.equal('AWS_PROFILE' in env, false)
    assert.equal(env.HOME, '/home/kira', 'it still has to find the AWS configuration')
  })

  it('never puts the profile name through a shell, whatever the project is called', async () => {
    const run = runner({ stdout: JSON.stringify(identity) })
    await cloudReadiness({ project: project({ profile: 'acme-dev-ro', access: 'admin' }), run })
    assert.equal(run.calls[0].args.some((arg) => /[;&|$`]/.test(arg)), false)
  })
})
