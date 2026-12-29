import assert from 'node:assert/strict'
import test from 'node:test'

import {
  beginBlockingWait,
  checkpointTaskTiming,
  createWaitTracker,
  currentElapsedMs,
  endBlockingWait,
  finishTaskTiming,
  networkRetryWaitId,
} from '../lib/timing.js'

function record(overrides = {}) {
  return {
    status: 'estimated',
    createdAt: 900,
    startedAt: 1000,
    blockingWaits: createWaitTracker(),
    ...overrides,
  }
}

test('subtracts overlapping blocking waits from the actual duration', () => {
  const current = record()
  assert.equal(beginBlockingWait(current, 'pause-a', 1100), true)
  assert.equal(beginBlockingWait(current, 'pause-b', 1200), true)
  assert.equal(beginBlockingWait(current, 'pause-a', 1250), false)
  assert.equal(endBlockingWait(current, 'pause-a', 1300), true)
  assert.equal(current.blockingWaits.startedAt, 1100)
  assert.equal(endBlockingWait(current, 'pause-b', 1500), true)
  assert.equal(current.blockingWaits.startedAt, null)
  assert.deepEqual(finishTaskTiming(current, 2000), {
    wallMs: 1000,
    waitingMs: 400,
    actualMs: 600,
  })
})

test('coalesces user-decision and network-retry waits that overlap', () => {
  const current = record()
  assert.equal(beginBlockingWait(current, 'user-question', 1100), true)
  assert.equal(beginBlockingWait(current, 'network-retry', 1300), true)
  assert.equal(endBlockingWait(current, 'user-question', 1500), true)
  assert.equal(endBlockingWait(current, 'network-retry', 1700), true)
  assert.deepEqual(finishTaskTiming(current, 2000), {
    wallMs: 1000,
    waitingMs: 600,
    actualMs: 400,
  })
})

test('a wait still active at turn/end is excluded up to the end boundary', () => {
  const current = record()
  assert.equal(beginBlockingWait(current, 'pause-a', 1200), true)
  assert.deepEqual(finishTaskTiming(current, 2000), {
    wallMs: 1000,
    waitingMs: 800,
    actualMs: 200,
  })
})

test('ignores unknown ids, waits before the task starts, and waits on done records', () => {
  const current = record()
  assert.equal(endBlockingWait(current, 'unknown', 1100), false)

  const early = record({ startedAt: null })
  assert.equal(beginBlockingWait(early, 'early', 1100), false)

  const done = record({ status: 'done' })
  assert.equal(beginBlockingWait(done, 'late', 1100), false)
  assert.equal(beginBlockingWait({ ...current, startedAt: null }, 'no-start', 1100), false)
})

test('the waiting interval never exceeds the measured wall time', () => {
  const current = record({ startedAt: 2000, blockingWaits: createWaitTracker() })
  current.blockingWaits.activeIds.add('stale')
  current.blockingWaits.startedAt = 1000
  current.blockingWaits.elapsedMs = 50
  assert.deepEqual(finishTaskTiming(current, 2100), {
    wallMs: 100,
    waitingMs: 100,
    actualMs: 0,
  })
})

test('reports active elapsed time and freezes it while paused', () => {
  const current = record()
  assert.equal(beginBlockingWait(current, 'wait', 1000), true)
  assert.equal(endBlockingWait(current, 'wait', 1200), true)
  assert.equal(currentElapsedMs(current, 1600), 400)
  assert.equal(checkpointTaskTiming(current, 1600), true)
  current.status = 'paused'
  assert.equal(currentElapsedMs(current, 999999), 400)
  current.status = 'done'
  current.actualMs = 250
  assert.equal(currentElapsedMs(current, 999999), 250)
  assert.equal(currentElapsedMs(null), 0)
})

test('derives one stable id per provider retry attempt', () => {
  assert.equal(
    networkRetryWaitId({ retryId: 'chain-a', retry: 1 }),
    'network-retry:chain-a:1',
  )
  assert.notEqual(
    networkRetryWaitId({ retryId: 'chain-a', retry: 1 }),
    networkRetryWaitId({ retryId: 'chain-a', retry: 2 }),
  )
  assert.equal(networkRetryWaitId({ retryId: '', retry: 1 }), null)
  assert.equal(networkRetryWaitId({ retryId: 'chain-a', retry: 1.5 }), null)
  assert.equal(networkRetryWaitId(undefined), null)
})
