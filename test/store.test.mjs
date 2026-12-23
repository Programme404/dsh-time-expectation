import assert from 'node:assert/strict'
import test from 'node:test'

import { createOverrideStore } from '../lib/store.js'
import { latestHumanPrompt } from '../lib/transcript.js'

test('a pending override applies once to the next human message and stays stable within that turn', () => {
  const store = createOverrideStore()
  store.setPending('s1', 7, 12)

  assert.equal(store.resolveFor('s1', 12), null)
  assert.equal(store.resolveFor('s1', 14), 7)
  assert.equal(store.resolveFor('s1', 14), 7)
  assert.equal(store.resolveFor('s1', 15), null)
  assert.equal(store.pendingFor('s1'), null)
})

test('the first human message can receive an override and clear cancels it', () => {
  const store = createOverrideStore()
  store.setPending('s2', 4, null)
  assert.equal(store.resolveFor('s2', 0), 4)

  store.setPending('s3', 9, 5)
  store.clearPending('s3')
  assert.equal(store.resolveFor('s3', 6), null)
  assert.equal(store.pendingFor('s3'), null)
})

test('finds only the latest direct human prompt', () => {
  const events = [
    { seq: 1, type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'first' }] } },
    { seq: 2, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: 'answer' }] } } },
    { seq: 3, type: 'user/message', data: { role: 'user', source: { kind: 'file-change' }, content: [{ type: 'text', text: 'context snapshot' }] } },
    { seq: 4, type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'latest ' }, { type: 'image' }, { type: 'text', text: 'question' }] } },
  ]
  const session = { snapshotEvents: () => events }
  assert.deepEqual(latestHumanPrompt(session), { seq: 4, id: undefined, text: 'latest \nquestion' })
  assert.equal(latestHumanPrompt({ snapshotEvents: () => [] }), null)
  assert.equal(latestHumanPrompt(null), null)
})
