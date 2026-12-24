import assert from 'node:assert/strict'
import test from 'node:test'

import { createOverrideStore } from '../lib/store.js'
import { humanPromptFromMessages, latestHumanPrompt } from '../lib/transcript.js'

test('a pending override applies once to the next human message and stays stable within that turn', () => {
  const store = createOverrideStore()
  store.setPending('s1', 7, 'm-10')

  assert.deepEqual(store.pendingFor('s1'), { minutes: 7, afterId: 'm-10' })
  assert.equal(store.resolveFor('s1', 'm-10'), null)
  assert.equal(store.resolveFor('s1', 'm-11'), 7)
  assert.equal(store.resolveFor('s1', 'm-11'), 7)
  assert.equal(store.resolveFor('s1', 'm-12'), null)
  assert.equal(store.pendingFor('s1'), null)
})

test('the first human message can receive an override and clear cancels it', () => {
  const store = createOverrideStore()
  store.setPending('s2', 4, null)
  assert.equal(store.resolveFor('s2', 'm-1'), 4)

  store.setPending('s3', 9, 'm-5')
  store.clearPending('s3')
  assert.equal(store.resolveFor('s3', 'm-6'), null)
  assert.equal(store.pendingFor('s3'), null)
})

test('finds only the latest direct human prompt', () => {
  const events = [
    { seq: 1, type: 'user/message', data: { id: 'm-1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'first' }] } },
    { seq: 2, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: 'answer' }] } } },
    { seq: 3, type: 'user/message', data: { role: 'user', source: { kind: 'file-change' }, content: [{ type: 'text', text: 'context snapshot' }] } },
    { seq: 4, type: 'user/message', data: { id: 'm-4', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'latest ' }, { type: 'image' }, { type: 'text', text: 'question' }] } },
  ]
  const session = { snapshotEvents: () => events }
  assert.deepEqual(latestHumanPrompt(session), { seq: 4, id: 'm-4', key: 'm-4', text: 'latest \nquestion' })
  assert.equal(latestHumanPrompt({ snapshotEvents: () => [] }), null)
  assert.equal(latestHumanPrompt(null), null)
})

test('takes the last direct human prompt from a claimed pre-step batch', () => {
  const messages = [
    { id: 'context-1', role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'context' }] },
    { id: 'm-1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'first' }] },
    { id: 'm-2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'latest' }, { type: 'text', text: 'prompt' }] },
    { id: 'm-tool', role: 'user', source: { kind: 'goal' }, content: [{ type: 'text', text: 'continuation' }] },
  ]
  assert.deepEqual(humanPromptFromMessages(messages), { id: 'm-2', key: 'm-2', text: 'latest\nprompt' })
  assert.equal(humanPromptFromMessages([]), null)
  assert.equal(humanPromptFromMessages(null), null)
})
