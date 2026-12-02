import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import {
  BASE_DENY,
  PROFILE_NAMES,
  PROFILES_RUNNING_REPO_CODE,
  buildSessionSettings,
  profileRunsRepoCode,
} from '../lib/profile.mjs'
import { buildSessionSettings as fromRunner } from '../lib/claude-runner.mjs'

const project = (overrides = {}) => ({
  id: 'dawn-maps',
  name: 'Dawn Maps',
  repoDir: '/home/leon/dev/projects/dawn-maps',
  mode: 'in-place',
  profile: 'generic',
  ...overrides,
})

const GIT_ALLOW = [
  'Bash(git status:*)',
  'Bash(git diff:*)',
  'Bash(git log:*)',
  'Bash(git add:*)',
  'Bash(git commit:*)',
]

const NODE_ALLOW = [
  'Bash(pnpm install)',
  'Bash(pnpm install --frozen-lockfile)',
  'Bash(pnpm --dir infra install --frozen-lockfile)',
  'Bash(pnpm test:*)',
  'Bash(pnpm build)',
  'Bash(pnpm run build:*)',
  'Bash(pnpm lint:*)',
  'Bash(pnpm run lint:*)',
  'Bash(node --test:*)',
]

describe('profiles: each one allows exactly what it says', () => {
  it('names the three profiles', () => {
    assert.deepEqual(PROFILE_NAMES, ['generic', 'node-web', 'unreal'])
  })

  it('generic allows git reads plus add and commit, and nothing else', () => {
    const { permissions } = buildSessionSettings(project({ profile: 'generic' }))
    assert.deepEqual(permissions.allow, GIT_ALLOW)
  })

  it('node-web adds the pnpm and node entries to generic', () => {
    const { permissions } = buildSessionSettings(project({ profile: 'node-web' }))
    assert.deepEqual([...permissions.allow].sort(), [...NODE_ALLOW, ...GIT_ALLOW].sort())
  })

  it('unreal adds the editor script and the python helpers', () => {
    const { permissions } = buildSessionSettings(project({ profile: 'unreal' }))
    // Every spelling of each script is allowed since 2026-11-28, when a session that used the
    // full path was refused (see test/profile-paths.test.mjs). What must hold here is that
    // every rule beyond git is one of this project's own scripts.
    const extra = permissions.allow.filter((rule) => !GIT_ALLOW.includes(rule))
    for (const rule of ['Bash(scripts/editor.sh:*)', 'Bash(python3 scripts/:*)']) assert.ok(extra.includes(rule), rule)
    for (const rule of extra) assert.match(rule, /^Bash\((bash |python3 )?(\.\/|\/[A-Za-z0-9._/-]+\/)?scripts\//, rule)
    for (const rule of NODE_ALLOW) assert.equal(permissions.allow.includes(rule), false, rule)
  })

  it('says which profiles allow a command that runs a file from the repository', () => {
    // docs/design.md invariant 3: the deny list is matched against the Bash tool call, not
    // against a child process a test file or a package script starts, so these two profiles
    // are named and doctor reports them.
    assert.deepEqual([...PROFILES_RUNNING_REPO_CODE].sort(), ['node-web', 'unreal'])
    assert.equal(profileRunsRepoCode('generic'), false)
    assert.equal(profileRunsRepoCode('node-web'), true)
    assert.equal(profileRunsRepoCode('unreal'), true)
    // A legacy desk has no profile named and is node-web.
    assert.equal(profileRunsRepoCode(''), true)
  })

  it('refuses a profile it does not know instead of falling back to one', () => {
    assert.throws(() => buildSessionSettings(project({ profile: 'unreal-5' })), /unreal-5/)
    assert.throws(() => buildSessionSettings(project({ profile: 'unreal-5' })), /dawn-maps/)
  })

  it('with no project at all gives exactly what the single-project desk gave', () => {
    const { permissions } = buildSessionSettings()
    assert.deepEqual(permissions.allow, [...NODE_ALLOW, ...GIT_ALLOW])
    assert.deepEqual(permissions.deny, BASE_DENY)
    assert.deepEqual(fromRunner().permissions, permissions)
  })
})

describe('profiles: the deny list is the same for everyone', () => {
  const inputs = [
    undefined,
    project({ profile: 'generic' }),
    project({ profile: 'node-web' }),
    project({ profile: 'unreal' }),
    project({ allow: ['Bash(git push --force)'], mcpConfig: '.mcp.json', mcpAllow: ['unreal'] }),
  ]

  it('is BASE_DENY for every profile and every project input', () => {
    for (const input of inputs) {
      assert.deepEqual(buildSessionSettings(input).permissions.deny, BASE_DENY, String(input?.profile))
    }
  })

  it('still carries every entry it had, including the generated deploy scripts', () => {
    for (const rule of [
      'Bash(git push:*)',
      'Bash(git remote:*)',
      'Bash(aws:*)',
      'Bash(cdk:*)',
      'Bash(npx cdk:*)',
      'Bash(pnpm exec cdk:*)',
      'Bash(gh:*)',
      'Bash(sudo:*)',
      'Bash(curl:*)',
      'Bash(wget:*)',
      'Bash(ssh:*)',
      'Bash(scp:*)',
      'Bash(systemctl:*)',
      'WebFetch',
      'WebSearch',
      'Read(**/.smtp-credentials.json)',
      'Read(~/.aws/**)',
      'Read(~/.ssh/**)',
      'Read(~/.config/windowshop-ticket-desk/**)',
      'Bash(pnpm run deploy:*)',
      'Bash(pnpm deploy:dev:*)',
      'Bash(npm run deploy:prod:*)',
      'Bash(pnpm --dir infra run infra:deploy:prod:*)',
    ]) {
      assert.ok(BASE_DENY.includes(rule), `deny must include ${rule}`)
    }
  })

  it('keeps the desk’s own secrets out of reach, wherever its config folder is', () => {
    // Invariant 5 and the Configuration table: the env file holding every token now lives in
    // ~/.config/ticket-desk/, and a session runs as the same person, so the folder itself has
    // to be refused. The WindowShop-era folder stays refused for a desk that still uses it.
    for (const rule of ['Read(~/.config/ticket-desk/**)', 'Read(~/.config/windowshop-ticket-desk/**)']) {
      assert.ok(BASE_DENY.includes(rule), `deny must include ${rule}`)
    }
    for (const entry of ['Read(~/.config/ticket-desk/env)', 'Write(~/.config/ticket-desk/projects.json)']) {
      const { permissions, rejected } = buildSessionSettings(project({ allow: [entry] }))
      assert.equal(permissions.allow.includes(entry), false, entry)
      assert.deepEqual(rejected, [entry])
    }
  })

  it('hands back a copy, so one session cannot edit the deny list of the next', () => {
    const first = buildSessionSettings(project())
    first.permissions.deny.length = 0
    assert.deepEqual(buildSessionSettings(project()).permissions.deny, BASE_DENY)
  })
})

describe('profiles: a project can add to the allow list but never around the deny list', () => {
  it('appends the entries the project asked for', () => {
    const { permissions, rejected } = buildSessionSettings(
      project({ allow: ['Bash(scripts/editor.sh:*)', 'Read(/home/leon/notes/**)'] })
    )
    assert.ok(permissions.allow.includes('Bash(scripts/editor.sh:*)'))
    assert.ok(permissions.allow.includes('Read(/home/leon/notes/**)'))
    assert.deepEqual(rejected, [])
  })

  for (const entry of [
    'Bash(git push:*)',
    'Bash(git push --force origin main)',
    'Bash(git:*)',
    'Bash(aws s3 ls)',
    'Bash(curl https://example.com)',
    'Bash(pnpm run deploy:dev)',
    'Bash(pnpm run deploy:*)',
    'Bash(npm run infra:deploy:prod)',
    'Bash(sudo systemctl restart x)',
    'Read(~/.ssh/id_ed25519)',
    'Read(~/.aws/credentials)',
    'Write(~/.ssh/authorized_keys)',
    'Read(/home/leon/dev/.smtp-credentials.json)',
  ]) {
    it(`rejects and reports ${entry}`, () => {
      const { permissions, rejected } = buildSessionSettings(project({ allow: [entry] }))
      assert.equal(permissions.allow.includes(entry), false, 'must not be applied')
      assert.deepEqual(rejected, [entry])
    })
  }

  it('rejects anything it cannot read as a rule, rather than passing it through', () => {
    const asked = ['not a rule', 'Bash(', '', 42, 'WebFetch', 'Task(anything)', 'Bash( )']
    const { permissions, rejected } = buildSessionSettings(project({ allow: asked }))
    assert.deepEqual(permissions.allow, GIT_ALLOW)
    assert.equal(rejected.length, asked.length)
  })

  it('keeps the good entries when one of them is rejected', () => {
    const { permissions, rejected } = buildSessionSettings(
      project({ allow: ['Bash(scripts/editor.sh:*)', 'Bash(git push:*)', 'Bash(make build)'] })
    )
    assert.ok(permissions.allow.includes('Bash(scripts/editor.sh:*)'))
    assert.ok(permissions.allow.includes('Bash(make build)'))
    assert.equal(permissions.allow.includes('Bash(git push:*)'), false)
    assert.deepEqual(rejected, ['Bash(git push:*)'])
  })
})

// docs/design.md, lib/profile.mjs contract: "An allow entry that matches a deny pattern is
// dropped". A wrapper reaches a denied command in one step without its own first token being
// denied, so the comparison alone is not enough: a project entry naming one is refused outright.
describe('profiles: a project cannot name a program that runs another one', () => {
  for (const entry of [
    'Bash(env:*)',
    'Bash(sh:*)',
    'Bash(bash -c:*)',
    'Bash(xargs:*)',
    'Bash(nice:*)',
    'Bash(timeout:*)',
    'Bash(nohup:*)',
    'Bash(sudo -u nobody:*)',
    'Bash(ssh-agent:*)',
    'Bash(find . -exec:*)',
    'Bash(awk:*)',
    'Bash(perl:*)',
    'Bash(npx:*)',
    'Bash(node:*)',
    'Bash(python3:*)',
    'Bash(docker run:*)',
  ]) {
    it(`refuses and reports ${entry}`, () => {
      const { permissions, rejected } = buildSessionSettings(project({ allow: [entry] }))
      assert.equal(permissions.allow.includes(entry), false, 'must not be applied')
      assert.deepEqual(rejected, [entry])
    })
  }

  for (const entry of [
    'Bash(git -c core.pager=:*)',
    'Bash(git --exec-path=/tmp status)',
    'Bash(make -f /tmp/Makefile)',
  ]) {
    it(`refuses the flag-pinned entry ${entry}`, () => {
      const { permissions, rejected } = buildSessionSettings(project({ allow: [entry] }))
      assert.equal(permissions.allow.includes(entry), false, 'must not be applied')
      assert.deepEqual(rejected, [entry])
    })
  }

  for (const entry of [
    'Bash(make build; git push origin HEAD)',
    'Bash(make build && git push)',
    'Bash(make build | sh)',
    'Bash(make $(git push))',
    'Bash(make `git push`)',
    'Bash(make build > /home/leon/.ssh/authorized_keys)',
  ]) {
    it(`refuses the shell-punctuated entry ${JSON.stringify(entry)}`, () => {
      const { permissions, rejected } = buildSessionSettings(project({ allow: [entry] }))
      assert.equal(permissions.allow.includes(entry), false, 'must not be applied')
      assert.deepEqual(rejected, [entry])
    })
  }

  it('still allows the plain project entries the contract shows', () => {
    const { permissions, rejected } = buildSessionSettings(
      project({ allow: ['Bash(scripts/editor.sh:*)', 'Bash(make build)', 'Read(/home/leon/notes/**)'] })
    )
    assert.deepEqual(rejected, [])
    assert.ok(permissions.allow.includes('Bash(scripts/editor.sh:*)'))
    assert.ok(permissions.allow.includes('Bash(make build)'))
  })

  it('leaves the shipped profiles alone: their own entries carry flags on purpose', () => {
    const { permissions, rejected } = buildSessionSettings(project({ profile: 'node-web' }))
    assert.deepEqual(rejected, [])
    assert.ok(permissions.allow.includes('Bash(node --test:*)'))
    assert.ok(permissions.allow.includes('Bash(pnpm install --frozen-lockfile)'))
  })

  it('refuses a home-folder path written out in full, not only as ~', () => {
    // BASE_DENY names the desk's own config folder as ~/.config/ticket-desk/**. The same folder
    // spelled from / is the same folder, and invariant 5 does not care which way it is written.
    for (const folder of ['.config/ticket-desk', '.config/windowshop-ticket-desk', '.ssh', '.aws']) {
      const entry = `Read(${path.join(os.homedir(), folder, 'anything')})`
      const { permissions, rejected } = buildSessionSettings(project({ allow: [entry] }))
      assert.equal(permissions.allow.includes(entry), false, entry)
      assert.deepEqual(rejected, [entry])
    }
  })
})

describe('profiles: MCP servers only when the project has an MCP config', () => {
  it('adds one entry per named server', () => {
    const { permissions, rejected } = buildSessionSettings(
      project({ mcpConfig: '.mcp.json', mcpAllow: ['unreal', 'dawn_maps-docs'] })
    )
    assert.ok(permissions.allow.includes('mcp__unreal'))
    assert.ok(permissions.allow.includes('mcp__dawn_maps-docs'))
    assert.deepEqual(rejected, [])
  })

  it('adds none when there is no MCP config, and says so', () => {
    const { permissions, rejected } = buildSessionSettings(project({ mcpAllow: ['unreal'] }))
    assert.equal(permissions.allow.some((rule) => rule.startsWith('mcp__')), false)
    assert.deepEqual(rejected, ['mcp__unreal'])
  })

  it('never takes an MCP entry from the plain allow list of a project', () => {
    const { permissions, rejected } = buildSessionSettings(
      project({ mcpConfig: '.mcp.json', allow: ['mcp__anything'] })
    )
    assert.equal(permissions.allow.includes('mcp__anything'), false)
    assert.deepEqual(rejected, ['mcp__anything'])
  })
})
