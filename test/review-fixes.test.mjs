import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildClaudeArgs } from '../lib/claude-runner.mjs'
import { BASE_DENY } from '../lib/profile.mjs'
import { PLANNING_SETTINGS, PLANNING_RULES } from '../lib/planner.mjs'
import { loadProjects, validateProjects } from '../lib/projects.mjs'

const SESSION = '0b6f4c1e-8f0a-4d3e-9c57-2a1d5e7b9f10'
const PROFILES = ['generic', 'node-web', 'unreal']
const PROJECT = { id: 'garden', name: 'Garden', channelId: 'C0GARDEN01', repoDir: '/repos/garden', mode: 'worktree', worktreeRoot: '/trees/garden', intake: { kind: 'none' } }

/**
 * Found by review on 2026-11-28 and confirmed with a real session: a repository's own
 * .claude/settings.json can define hooks, and Claude Code runs them as shell commands with no
 * permission check. A cloned or pulled repository would run code in a "read-only" planning
 * session. Only the owner's own settings are read.
 */
describe('a session never loads settings from the repository it works in', () => {
  it('reads the owner’s settings only, for ordinary and planning sessions alike', () => {
    for (const args of [
      buildClaudeArgs({ sessionId: SESSION, resume: false }),
      buildClaudeArgs({ sessionId: SESSION, resume: true, project: { ...PROJECT, profile: 'generic' } }),
      buildClaudeArgs({ sessionId: SESSION, resume: false, planning: { settings: PLANNING_SETTINGS, rules: PLANNING_RULES } }),
    ]) {
      assert.equal(args[args.indexOf('--setting-sources') + 1], 'user')
    }
  })

  it('cannot write the files that would give it that power next time', () => {
    for (const rule of ['Edit(.claude/**)', 'Write(.claude/**)', 'Edit(**/.claude/**)', 'Write(**/.claude/**)', 'Edit(.git/**)', 'Write(.git/**)', 'Edit(**/.git/**)', 'Write(**/.git/**)']) {
      assert.ok(BASE_DENY.includes(rule), rule)
    }
  })
})

describe('more places a session must not read', () => {
  it('covers the desk’s own records, other programs’ credentials, and process memory', () => {
    for (const rule of [
      'Read(//proc/**)',
      'Read(~/.local/state/ticket-desk/sessions.json)',
      'Read(~/.local/state/ticket-desk/logs/**)',
      'Read(~/.local/state/ticket-desk/archive/**)',
      'Read(~/.local/state/windowshop-ticket-desk/sessions.json)',
      'Read(~/.local/state/windowshop-ticket-desk/logs/**)',
      'Read(~/.local/state/windowshop-ticket-desk/archive/**)',
      'Read(~/.bash_history)',
      'Read(~/.zsh_history)',
      'Read(~/.config/gcloud/**)',
      'Read(~/.azure/**)',
      'Read(~/.config/Slack/**)',
      'Read(~/.mozilla/**)',
      'Read(~/.config/google-chrome/**)',
      'Read(~/.var/app/**)',
      'Read(~/.password-store/**)',
      'Read(~/.terraform.d/**)',
      'Read(~/.cargo/credentials*)',
      'Read(~/.vault-token)',
      'Read(~/.config/rclone/**)',
    ]) {
      assert.ok(BASE_DENY.includes(rule), rule)
    }
  })
})

describe('configuration that could be turned against the owner is refused', () => {
  const file = (content) => {
    const target = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'review-fixes-')), 'projects.json')
    fs.writeFileSync(target, JSON.stringify(content))
    return target
  }
  const load = (content) => loadProjects({ file: file(content), profileNames: PROFILES })

  it('refuses a project name that Slack would read as a mention or a link', () => {
    for (const name of ['<!channel>', 'Garden <@U123>', 'a > b']) {
      assert.throws(() => validateProjects([{ ...PROJECT, name }], { profileNames: PROFILES }), /name/)
    }
    assert.equal(validateProjects([{ ...PROJECT, name: 'Leon & Kira' }], { profileNames: PROFILES })[0].name, 'Leon & Kira')
  })

  it('refuses a hooks folder a session could write to', () => {
    for (const hooksDir of ['/repos/garden/hooks', '/repos/garden', '/trees/garden/x', '/new/hooks', '/wt/hooks']) {
      assert.throws(() => load({ desk: { hooksDir, newProjectRoot: '/new', worktreeBase: '/wt' }, projects: [PROJECT] }), /hooksDir/, hooksDir)
    }
    assert.equal(load({ desk: { hooksDir: '/home/me/.config/desk/hooks', newProjectRoot: '/new', worktreeBase: '/wt' }, projects: [PROJECT] }).desk.hooksDir, '/home/me/.config/desk/hooks')
  })

  it('refuses a worktree folder inside the folder new repositories go in, and the reverse', () => {
    assert.throws(() => load({ desk: { newProjectRoot: '/new', worktreeBase: '/new' }, projects: [PROJECT] }), /worktreeBase/)
    assert.throws(() => load({ desk: { newProjectRoot: '/new', worktreeBase: '/new/trees' }, projects: [PROJECT] }), /worktreeBase/)
    assert.throws(() => load({ desk: { newProjectRoot: '/wt/new', worktreeBase: '/wt' }, projects: [PROJECT] }), /worktreeBase/)
  })
})
