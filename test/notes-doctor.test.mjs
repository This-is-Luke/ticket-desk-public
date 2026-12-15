import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { checkNotes } from '../lib/doctor.mjs'

const MODEL = 'hf.co/unsloth/gemma-4-e4b-it-GGUF:Q4_K_M'
const tags = (names) => async (url) => {
  assert.match(String(url), /^http:\/\/127\.0\.0\.1:11434\/api\/tags$/)
  return new Response(JSON.stringify({ models: names.map((name) => ({ name, model: name })) }), { status: 200 })
}

describe('doctor: notes', () => {
  it('passes quietly when notes are not set up', async () => {
    const check = await checkNotes({ env: {} })
    assert.equal(check.ok, true)
    assert.match(check.detail, /off/)
  })
  it('fails a model address that is not on this computer', async () => {
    const check = await checkNotes({ env: { TICKET_NOTES_MODEL: MODEL, TICKET_NOTES_URL: 'http://10.0.0.2:11434' } })
    assert.equal(check.ok, false)
    assert.match(check.detail, /TICKET_NOTES_URL/)
  })
  it('passes when the local model server has the model', async () => {
    const check = await checkNotes({ env: { TICKET_NOTES_MODEL: MODEL }, fetchImpl: tags(['other:latest', MODEL]) })
    assert.equal(check.ok, true, check.detail)
    assert.match(check.detail, /gemma/)
  })
  it('fails with the command that fixes it when the model is missing', async () => {
    const check = await checkNotes({ env: { TICKET_NOTES_MODEL: MODEL }, fetchImpl: tags(['other:latest']) })
    assert.equal(check.ok, false)
    assert.match(check.fix, /ollama pull/)
  })
  it('fails when nothing answers at the address', async () => {
    const check = await checkNotes({
      env: { TICKET_NOTES_MODEL: MODEL },
      fetchImpl: async () => {
        throw new TypeError('fetch failed')
      },
    })
    assert.equal(check.ok, false)
    assert.match(check.detail, /did not answer/)
  })
  it('checks the notes folder exists when one is set', async () => {
    const check = await checkNotes({
      env: { TICKET_NOTES_MODEL: MODEL, TICKET_NOTES_DIR: '/definitely/not/here/notes' },
      fetchImpl: tags([MODEL]),
    })
    assert.equal(check.ok, false)
    assert.match(check.detail, /folder/)
  })
})

describe('daemon wiring: notes', () => {
  const source = fs.readFileSync(path.join(import.meta.dirname, '..', 'daemon.mjs'), 'utf8')
  it('handles the note message and both note buttons', () => {
    assert.match(source, /route\.kind === 'note'\)/)
    assert.match(source, /route\.kind === 'note-start'\)/)
    assert.match(source, /route\.kind === 'note-dismiss'\)/)
  })
  it('starts a note card only through converse, the one path every Start takes', () => {
    const start = source.slice(source.indexOf("route.kind === 'note-start'"))
    assert.match(start.slice(0, 1200), /await converse\(project, route\.threadTs/)
  })
  it('answers a press on a card whose record is gone, rather than doing nothing', () => {
    const start = source.slice(source.indexOf("route.kind === 'note-start'"))
    assert.match(start.slice(0, 600), /store\.getNote\(route\.identifier\)\?\.projectId !== project\.id/)
    assert.match(start.slice(0, 600), /out of date/)
  })
  it('runs a note session as one that is not tied to a tracker', () => {
    assert.match(source, /noteFromThread\(project, threadTs\)/)
    assert.match(source, /buildNotePrompt\(/)
  })
})
