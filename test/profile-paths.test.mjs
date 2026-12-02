import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { BASE_DENY, buildSessionSettings } from '../lib/profile.mjs'

const dawnMaps = { id: 'dawn-maps', name: 'Dawn Maps', repoDir: '/var/home/leon/dev/projects/dawn-maps', mode: 'in-place', profile: 'unreal' }

/**
 * Found live on 2026-11-28: a Dawn Maps session ran the editor script by its full path
 * (`/…/dawn-maps/scripts/editor.sh start`) and was refused, because the profile only allowed
 * the short form `scripts/editor.sh`. A permission rule matches the words of the command, so
 * every way of writing the same script has to be allowed, or the session cannot use it.
 */
describe('a project’s own scripts are allowed however the path is written', () => {
  const { allow } = buildSessionSettings(dawnMaps).permissions

  it('allows the editor script as a short path, a ./ path and a full path', () => {
    for (const rule of [
      'Bash(scripts/editor.sh:*)',
      'Bash(./scripts/editor.sh:*)',
      'Bash(/var/home/leon/dev/projects/dawn-maps/scripts/editor.sh:*)',
      'Bash(bash scripts/editor.sh:*)',
      'Bash(bash /var/home/leon/dev/projects/dawn-maps/scripts/editor.sh:*)',
    ]) {
      assert.ok(allow.includes(rule), rule)
    }
  })

  it('allows the project’s Python scripts the same three ways', () => {
    for (const rule of [
      'Bash(python3 scripts/:*)',
      'Bash(python3 ./scripts/:*)',
      'Bash(python3 /var/home/leon/dev/projects/dawn-maps/scripts/:*)',
    ]) {
      assert.ok(allow.includes(rule), rule)
    }
  })

  it('names only this project’s folder, never another’s', () => {
    const other = buildSessionSettings({ ...dawnMaps, repoDir: '/repos/other' }).permissions.allow
    assert.equal(other.some((rule) => rule.includes('/var/home/leon')), false)
    assert.ok(other.includes('Bash(/repos/other/scripts/editor.sh:*)'))
  })

  it('adds no full-path rules when the folder is missing, relative, or has characters a rule cannot carry', () => {
    for (const repoDir of [undefined, '', 'relative/dir', '/repos/with space', '/repos/a(b)', '/repos/a:b', '/repos/star*']) {
      const rules = buildSessionSettings({ ...dawnMaps, repoDir }).permissions.allow
      assert.equal(rules.some((rule) => /Bash\((bash |python3 )?\//.test(rule)), false, String(repoDir))
      assert.ok(rules.includes('Bash(scripts/editor.sh:*)'))
    }
  })

  it('leaves the deny list and the other profiles exactly as they were', () => {
    assert.deepEqual(buildSessionSettings(dawnMaps).permissions.deny, [...BASE_DENY])
    const generic = buildSessionSettings({ ...dawnMaps, profile: 'generic' }).permissions.allow
    assert.equal(generic.some((rule) => rule.includes('scripts/')), false)
  })
})
