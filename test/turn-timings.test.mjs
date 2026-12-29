import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  createTurnTimingStore,
  TURN_TIMINGS_FILE,
  TURN_TIMING_SCHEMA,
} from '../lib/turn-timings.js'

function temporaryDirectory(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-time-expectation-turn-timings-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function timing(overrides = {}) {
  return {
    sessionId: 'session-a',
    turn: 2,
    at: 1700000000000,
    wallMs: 5000,
    waitingMs: 1500,
    outcome: 'completed',
    ...overrides,
  }
}

test('stores only waiting turns with duration-bearing outcomes and computes active time', (t) => {
  const dir = temporaryDirectory(t)
  const store = createTurnTimingStore(dir)

  assert.equal(store.record(timing({ waitingMs: 0 })), false)
  assert.equal(store.record(timing({ outcome: 'error' })), false)
  assert.equal(store.record(timing({ outcome: 'aborted' })), false)
  assert.equal(store.record(timing({ schema: 2 })), false)
  assert.equal(store.record(timing()), true)
  assert.equal(store.record(timing()), false)

  const file = path.join(dir, TURN_TIMINGS_FILE)
  const lines = fs.readFileSync(file, 'utf8').trim().split(/\r?\n/)
  assert.equal(lines.length, 1)
  const saved = JSON.parse(lines[0])
  assert.equal(saved.schema, TURN_TIMING_SCHEMA)
  assert.equal(saved.wallMs, 5000)
  assert.equal(saved.waitingMs, 1500)
  assert.equal(saved.actualMs, 3500)
  assert.equal(saved.outcome, 'completed')
})

test('reloads, deduplicates, filters sessions, and limits recent turns', (t) => {
  const dir = temporaryDirectory(t)
  const first = createTurnTimingStore(dir)
  assert.equal(first.record(timing({ turn: 1, waitingMs: 1000 })), true)
  assert.equal(first.record(timing({ turn: 3, waitingMs: 1000 })), true)
  assert.equal(first.record(timing({ sessionId: 'session-b', turn: 1, waitingMs: 1000 })), true)
  fs.appendFileSync(path.join(dir, TURN_TIMINGS_FILE), 'not json\n{"schema":1,"sessionId":"session-a"}\n', 'utf8')

  const reloaded = createTurnTimingStore(dir)
  assert.deepEqual(reloaded.forSession('session-a').map((entry) => entry.turn), [1, 3])
  assert.deepEqual(reloaded.forSession('session-b').map((entry) => entry.turn), [1])
  assert.deepEqual(reloaded.forSession('session-a', 1).map((entry) => entry.turn), [3])
  assert.deepEqual(reloaded.forSession('missing'), [])
  assert.equal(reloaded.record(timing({ turn: 3 })), false)
  assert.equal(reloaded.record(timing({ turn: 4 })), true)
  assert.deepEqual(reloaded.forSession('session-a').map((entry) => entry.turn), [1, 3, 4])
})
