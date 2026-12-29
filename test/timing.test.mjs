import assert from 'node:assert/strict'
import test from 'node:test'

import {
  beginUserWait,
  createWaitTracker,
  endUserWait,
  finishTaskTiming,
} from '../lib/timing.js'

function record(overrides = {}) {
  return {
    status: 'estimated',
    createdAt: 900,
    startedAt: 1000,
    userWaits: createWaitTracker(),
    ...overrides,
  }
}

test('subtracts overlapping user-decision waits from the actual duration', () => {
  const current = record()
  assert.equal(beginUserWait(current, 'pause-a', 1100), true)
  assert.equal(beginUserWait(current, 'pause-b', 1200), true)
  assert.equal(beginUserWait(current, 'pause-a', 1250), false)
  assert.equal(endUserWait(current, 'pause-a', 1300), true)
  assert.equal(current.userWaits.startedAt, 1100)
  assert.equal(endUserWait(current, 'pause-b', 1500), true)
  assert.equal(current.userWaits.startedAt, null)
  assert.deepEqual(finishTaskTiming(current, 2000), {
    wallMs: 1000,
    waitingMs: 400,
    actualMs: 600,
  })
})

test('a wait still active at turn/end is excluded up to the end boundary', () => {
  const current = record()
  assert.equal(beginUserWait(current, 'pause-a', 1200), true)
  assert.deepEqual(finishTaskTiming(current, 2000), {
    wallMs: 1000,
    waitingMs: 800,
    actualMs: 200,
  })
})

test('ignores unknown ids, waits before the task starts, and waits on done records', () => {
  const current = record()
  assert.equal(endUserWait(current, 'unknown', 1100), false)

  const early = record({ startedAt: null })
  assert.equal(beginUserWait(early, 'early', 1100), false)

  const done = record({ status: 'done' })
  assert.equal(beginUserWait(done, 'late', 1100), false)
  assert.equal(beginUserWait({ ...current, startedAt: null }, 'no-start', 1100), false)
})

test('the waiting interval never exceeds the measured wall time', () => {
  const current = record({ startedAt: 2000, userWaits: createWaitTracker() })
  current.userWaits.activeIds.add('stale')
  current.userWaits.startedAt = 1000
  current.userWaits.elapsedMs = 50
  assert.deepEqual(finishTaskTiming(current, 2100), {
    wallMs: 100,
    waitingMs: 100,
    actualMs: 0,
  })
})
