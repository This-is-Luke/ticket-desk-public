import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { addProject, linkDesk, loadProjects, validateDesk } from '../lib/projects.mjs'
import { DEFAULT_MODELS } from '../lib/models.mjs'

const PROFILES = ['generic', 'node-web', 'unreal']
const PROJECT = {
  id: 'windowshop',
  name: 'WindowShop',
  channelId: 'C0PROJECT1',
  repoDir: '/repos/windowshop',
  mode: 'worktree',
  worktreeRoot: '/trees/windowshop',
  intake: { kind: 'webhook', teamKeys: ['WS'] },
  profile: 'node-web',
}
const DESK = {
  controlChannelId: 'C0CONTROL1',
  newProjectRoot: '/repos',
  worktreeBase: '/trees',
  linearTeamKey: 'LEO',
  defaultProfile: 'generic',
  github: { owner: 'example-org', create: true },
  hooksDir: '/hooks',
}

function fileWith(content) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'desk-config-')), 'projects.json')
  fs.writeFileSync(file, JSON.stringify(content, null, 2))
  return file
}
const load = (file) => loadProjects({ file, profileNames: PROFILES })

describe('desk settings: optional, and strict when present (design-control: Configuration)', () => {
  it('is absent by default, which switches the control features off', () => {
    assert.equal(load(fileWith({ projects: [PROJECT] })).desk, null)
    assert.equal(validateDesk(undefined, { projects: [], profileNames: PROFILES }), null)
  })

  it('loads a complete desk block', () => {
    const desk = load(fileWith({ desk: DESK, projects: [PROJECT] })).desk
    // The desk block now always carries the list of models (see test/models.test.mjs).
    assert.deepEqual(desk, { ...DESK, models: DEFAULT_MODELS })
  })

  it('fills nothing in: an empty block is a desk with every feature unset', () => {
    assert.deepEqual(validateDesk({}, { projects: [], profileNames: PROFILES }), {
      controlChannelId: null,
      newProjectRoot: null,
      worktreeBase: null,
      linearTeamKey: null,
      defaultProfile: 'generic',
      github: null,
      hooksDir: null,
      models: DEFAULT_MODELS,
    })
  })

  for (const [name, bad, pattern] of [
    ['an unknown key', { ...DESK, hookDir: '/x' }, /unknown key "hookDir"/],
    ['a relative new-project folder', { ...DESK, newProjectRoot: 'repos' }, /newProjectRoot/],
    ['a relative worktree folder', { ...DESK, worktreeBase: './trees' }, /worktreeBase/],
    ['a relative hooks folder', { ...DESK, hooksDir: 'hooks' }, /hooksDir/],
    ['a malformed control channel', { ...DESK, controlChannelId: 'general' }, /controlChannelId/],
    ['a project’s channel as the control channel', { ...DESK, controlChannelId: 'C0PROJECT1' }, /already belongs to project "windowshop"/],
    ['a malformed team key', { ...DESK, linearTeamKey: 'leo' }, /linearTeamKey/],
    ['an unknown default profile', { ...DESK, defaultProfile: 'root' }, /defaultProfile/],
    ['a GitHub owner with a slash', { ...DESK, github: { owner: 'a/b', create: true } }, /github\.owner/],
    ['a GitHub block with an unknown key', { ...DESK, github: { owner: 'a', create: true, token: 'x' } }, /unknown key "token"/],
    ['a non-boolean create', { ...DESK, github: { owner: 'a', create: 'yes' } }, /github\.create/],
    ['a desk that is not an object', 'on', /desk must be an object/],
  ]) {
    it(`refuses ${name}`, () => {
      assert.throws(() => load(fileWith({ desk: bad, projects: [PROJECT] })), pattern)
    })
  }

  it('accepts syncStatus on a project, defaulting to true', () => {
    const registry = load(fileWith({ projects: [PROJECT, { ...PROJECT, id: 'b', name: 'B', channelId: null, intake: { kind: 'none' }, syncStatus: false }] }))
    assert.equal(registry.byId('windowshop').syncStatus, true)
    assert.equal(registry.byId('b').syncStatus, false)
    assert.throws(() => load(fileWith({ projects: [{ ...PROJECT, syncStatus: 'no' }] })), /syncStatus/)
  })
})

describe('linking the control channel', () => {
  it('sets it, keeps everything else, and can move it', () => {
    const file = fileWith({ desk: { ...DESK, controlChannelId: null }, projects: [PROJECT] })
    assert.deepEqual(linkDesk({ file, channelId: 'C0CONTROL9', profileNames: PROFILES }), { movedFrom: null })
    const after = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.equal(after.desk.controlChannelId, 'C0CONTROL9')
    assert.deepEqual(after.projects, [PROJECT])
    assert.equal(after.desk.hooksDir, '/hooks')
    assert.deepEqual(linkDesk({ file, channelId: 'C0CONTROL8', profileNames: PROFILES }), { movedFrom: 'C0CONTROL9' })
  })

  it('creates the desk block when the file has none', () => {
    const file = fileWith({ projects: [PROJECT] })
    linkDesk({ file, channelId: 'C0CONTROL9', profileNames: PROFILES })
    assert.equal(load(file).desk.controlChannelId, 'C0CONTROL9')
  })

  it('refuses a project’s channel, a malformed id and a missing file, changing nothing', () => {
    const file = fileWith({ projects: [PROJECT] })
    const before = fs.readFileSync(file, 'utf8')
    assert.throws(() => linkDesk({ file, channelId: 'C0PROJECT1', profileNames: PROFILES }), (error) => error.reason === 'channel-taken')
    assert.throws(() => linkDesk({ file, channelId: 'nope', profileNames: PROFILES }), (error) => error.reason === 'bad-channel')
    assert.throws(() => linkDesk({ file: '/nowhere/projects.json', channelId: 'C0CONTROL9', profileNames: PROFILES }), (error) => error.reason === 'unreadable')
    assert.equal(fs.readFileSync(file, 'utf8'), before)
  })
})

describe('adding a project to the registry file', () => {
  const NEW = { id: 'garden', name: 'Garden', channelId: null, repoDir: '/repos/garden', mode: 'worktree', worktreeRoot: '/trees/garden', baseBranch: 'main', intake: { kind: 'none' }, profile: 'generic' }

  it('appends it, leaves the rest and the desk block alone, and the file still loads', () => {
    const file = fileWith({ desk: DESK, projects: [PROJECT] })
    addProject({ file, project: NEW, profileNames: PROFILES })
    const after = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.deepEqual(after.projects[0], PROJECT)
    assert.deepEqual(after.projects[1], NEW)
    assert.deepEqual(after.desk, DESK)
    assert.equal(load(file).byId('garden').repoDir, '/repos/garden')
    assert.equal(fs.existsSync(`${file}.tmp`), false)
  })

  it('refuses a duplicate id, a taken channel, and anything the validator refuses — changing nothing', () => {
    const file = fileWith({ desk: DESK, projects: [PROJECT] })
    const before = fs.readFileSync(file, 'utf8')
    assert.throws(() => addProject({ file, project: { ...NEW, id: 'windowshop' }, profileNames: PROFILES }), /already used/)
    assert.throws(() => addProject({ file, project: { ...NEW, channelId: 'C0PROJECT1' }, profileNames: PROFILES }), /already belongs/)
    assert.throws(() => addProject({ file, project: { ...NEW, channelId: 'C0CONTROL1' }, profileNames: PROFILES }), /control channel/)
    assert.throws(() => addProject({ file, project: { ...NEW, repoDir: 'relative' }, profileNames: PROFILES }), /repoDir/)
    assert.throws(() => addProject({ file, project: { ...NEW, extra: 1 }, profileNames: PROFILES }), /unknown key/)
    assert.equal(fs.readFileSync(file, 'utf8'), before)
  })

  it('refuses when there is no projects file to add to', () => {
    assert.throws(() => addProject({ file: '/nowhere/projects.json', project: NEW, profileNames: PROFILES }), /cannot read/)
  })
})
