import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CARDED_FOLDER, pollNotesFolderOnce, startNotesFolder } from '../lib/intake-notes.mjs'

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ticket-desk-notes-folder-'))
const SHOP = { id: 'shop', name: 'Shop', channelId: 'C0SHOPSHOP' }
const UNLINKED = { id: 'spare', name: 'Spare', channelId: null }

function setup() {
  const folder = tmp()
  fs.mkdirSync(path.join(folder, 'shop'))
  fs.mkdirSync(path.join(folder, 'spare'))
  const carded = []
  const cardNote = async (project, note) => void carded.push({ project: project.id, ...note })
  return { folder, carded, cardNote }
}

describe('notes folder: a file dropped in a project folder becomes a note', () => {
  it('cards .txt and .md files, once each, and moves them out of the way first', async () => {
    const { folder, carded, cardNote } = setup()
    fs.writeFileSync(path.join(folder, 'shop', 'monday.txt'), 'fix the footer')
    fs.writeFileSync(path.join(folder, 'shop', 'tuesday.md'), '# add dark mode')
    fs.writeFileSync(path.join(folder, 'shop', 'picture.png'), 'not a note')
    const first = await pollNotesFolderOnce({ folder, projects: [SHOP], cardNote, maxBytes: 10_000 })
    assert.equal(first.carded, 2)
    assert.deepEqual(
      carded.map((entry) => [entry.project, entry.from, entry.note]).sort(),
      [
        ['shop', 'monday.txt', 'fix the footer'],
        ['shop', 'tuesday.md', '# add dark mode'],
      ]
    )
    assert.deepEqual(fs.readdirSync(path.join(folder, 'shop')).sort(), [CARDED_FOLDER, 'picture.png'])
    assert.equal(fs.readdirSync(path.join(folder, 'shop', CARDED_FOLDER)).length, 2)
    const second = await pollNotesFolderOnce({ folder, projects: [SHOP], cardNote, maxBytes: 10_000 })
    assert.equal(second.carded, 0)
    assert.equal(carded.length, 2)
  })

  it('leaves files for a project with no channel where they are', async () => {
    const { folder, carded, cardNote } = setup()
    fs.writeFileSync(path.join(folder, 'spare', 'note.txt'), 'later')
    await pollNotesFolderOnce({ folder, projects: [SHOP, UNLINKED], cardNote, maxBytes: 10_000 })
    assert.equal(carded.length, 0)
    assert.ok(fs.existsSync(path.join(folder, 'spare', 'note.txt')))
  })

  it('ignores folders no project owns, and files loose in the top folder', async () => {
    const { folder, carded, cardNote } = setup()
    fs.mkdirSync(path.join(folder, 'stranger'))
    fs.writeFileSync(path.join(folder, 'stranger', 'a.txt'), 'x')
    fs.writeFileSync(path.join(folder, 'loose.txt'), 'x')
    await pollNotesFolderOnce({ folder, projects: [SHOP], cardNote, maxBytes: 10_000 })
    assert.equal(carded.length, 0)
  })

  it('does not follow a link to somewhere else', async () => {
    const { folder, carded, cardNote } = setup()
    const secret = path.join(tmp(), 'secret.txt')
    fs.writeFileSync(secret, 'private')
    fs.symlinkSync(secret, path.join(folder, 'shop', 'link.txt'))
    await pollNotesFolderOnce({ folder, projects: [SHOP], cardNote, maxBytes: 10_000 })
    assert.equal(carded.length, 0)
  })

  it('does not read a file over the size limit, and says so through the same door', async () => {
    const { folder, carded, cardNote } = setup()
    fs.writeFileSync(path.join(folder, 'shop', 'huge.txt'), 'x'.repeat(200))
    await pollNotesFolderOnce({ folder, projects: [SHOP], cardNote, maxBytes: 100 })
    assert.equal(carded.length, 1)
    assert.equal(carded[0].note, null)
    assert.match(carded[0].refused, /too large|bytes/)
  })

  it('carries on with the next file when one fails, and reports it', async () => {
    const { folder } = setup()
    fs.writeFileSync(path.join(folder, 'shop', 'a.txt'), 'a')
    fs.writeFileSync(path.join(folder, 'shop', 'b.txt'), 'b')
    const errors = []
    let calls = 0
    const result = await pollNotesFolderOnce({
      folder,
      projects: [SHOP],
      maxBytes: 100,
      cardNote: async () => {
        calls += 1
        if (calls === 1) throw new Error('slack down')
      },
      log: (line) => errors.push(line),
    })
    assert.equal(calls, 2)
    assert.equal(result.carded, 1)
    assert.match(errors.join('\n'), /slack down/)
  })
})

describe('startNotesFolder', () => {
  it('makes a folder for each linked project and stops cleanly', async () => {
    const folder = path.join(tmp(), 'notes')
    const intake = startNotesFolder({
      folder,
      projects: () => [SHOP, UNLINKED],
      cardNote: async () => {},
      maxBytes: 100,
      pollSeconds: 3600,
      log: () => {},
    })
    await intake.ready
    intake.stop()
    assert.ok(fs.statSync(path.join(folder, 'shop')).isDirectory())
    assert.equal(fs.existsSync(path.join(folder, 'spare')), false)
  })
})
