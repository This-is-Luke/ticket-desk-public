import test from 'node:test'
import assert from 'node:assert/strict'
import { instructionsStamp, withFreshInstructions } from '../lib/prompt.mjs'

const trusted = { id: 'p', name: 'Proj', trustInstructions: true }
const reply = 'The approver replied in Slack:\n\ncarry on'

test('a first turn is left alone: the system prompt already carries the instructions', () => {
  const out = withFreshInstructions(reply, { project: trusted, instructions: 'Rule one.', seen: undefined, resumed: false })
  assert.equal(out.prompt, reply)
  assert.equal(out.stamp, instructionsStamp('Rule one.'))
})

test('a resumed session whose instructions have not changed is left alone', () => {
  const seen = instructionsStamp('Rule one.')
  const out = withFreshInstructions(reply, { project: trusted, instructions: 'Rule one.\n', seen, resumed: true })
  assert.equal(out.prompt, reply)
  assert.equal(out.stamp, seen)
})

test('a resumed session is handed instructions that changed since it last saw them', () => {
  const out = withFreshInstructions(reply, { project: trusted, instructions: 'Rule two.', seen: instructionsStamp('Rule one.'), resumed: true })
  assert.match(out.prompt, /standing instructions for Proj, written by its owner, have changed/)
  assert.match(out.prompt, /Rule two\./)
  assert.ok(out.prompt.endsWith(reply), 'the approver\'s words still come last, unaltered')
  assert.equal(out.stamp, instructionsStamp('Rule two.'))
})

test('a session started before stamps were kept is handed them once', () => {
  const first = withFreshInstructions(reply, { project: trusted, instructions: 'Rule one.', seen: undefined, resumed: true })
  assert.match(first.prompt, /Rule one\./)
  const second = withFreshInstructions(reply, { project: trusted, instructions: 'Rule one.', seen: first.stamp, resumed: true })
  assert.equal(second.prompt, reply)
})

test('a project that is not trusted to instruct never has its file put in a prompt', () => {
  for (const project of [{ ...trusted, trustInstructions: false }, { id: 'p', name: 'Proj' }, undefined]) {
    const out = withFreshInstructions(reply, { project, instructions: 'Rule two.', seen: 'x', resumed: true })
    assert.equal(out.prompt, reply)
    assert.equal(out.stamp, '')
  }
})

test('an emptied file adds nothing, and a long one is cut like the system prompt copy', () => {
  assert.equal(withFreshInstructions(reply, { project: trusted, instructions: '  ', seen: 'x', resumed: true }).prompt, reply)
  const long = withFreshInstructions(reply, { project: trusted, instructions: 'a'.repeat(50), seen: 'x', resumed: true, max: 10 })
  assert.match(long.prompt, /a{10}\n\(Cut here/)
  assert.doesNotMatch(long.prompt, /a{11}/)
})
