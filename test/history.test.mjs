import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  HISTORY_VERSION,
  createHistoryStore,
  defaultHistoryPath,
  summarizeHistory,
} from '../lib/history.js'

function record(complexity, estimatedSeconds, actualMs, at = 1) {
  return {
    at,
    messageId: `m-${at}`,
    complexity,
    estimatedSeconds,
    actualMs,
    chars: 100,
    outcome: 'completed',
  }
}

test('summarizes completed durations with medians and by-complexity calibration', () => {
  const summary = summarizeHistory([
    record('simple', 20, 10_000, 1),
    record('simple', 40, 80_000, 2),
    record('moderate', 120, 180_000, 3),
    record('complex', 300, 600_000, 4),
    { ...record('simple', 30, 1000, 5), outcome: 'aborted' },
  ])
  assert.equal(summary.samples, 4)
  assert.equal(summary.window, 4)
  assert.equal(summary.medianRatio, 1.75)
  assert.equal(summary.medianErrorPercent, 50)
  assert.deepEqual(summary.byComplexity.simple, {
    count: 2,
    medianActualSeconds: 45,
    medianRatio: 1.25,
  })
  assert.equal(summary.byComplexity.complex.medianRatio, 2)
  assert.equal(summary.recent.length, 4)
  assert.equal(summary.recent[0].actualSeconds, 10)
  assert.equal(summarizeHistory([]).medianRatio, null)
})

test('limits recent calibration rows but reports total completed samples', () => {
  const rows = Array.from({ length: 10 }, (_, index) => record('simple', 60, 60_000, index + 1))
  const summary = summarizeHistory(rows, 3)
  assert.equal(summary.samples, 10)
  assert.equal(summary.window, 3)
  assert.equal(summary.recent.length, 3)
  assert.equal(summary.recent[0].estimatedSeconds, 60)
})

test('persists history atomically and reloads it for a new estimator process', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-time-expectation-history-'))
  try {
    const file = path.join(dir, 'history.json')
    const store = createHistoryStore(file, { maxRecords: 3 })
    assert.deepEqual(store.summary().samples, 0)
    assert.equal(store.record(record('simple', 30, 15_000, 1)).persisted, true)
    store.record(record('moderate', 120, 240_000, 2))
    store.record(record('complex', 300, 600_000, 3))
    store.record(record('simple', 30, 60_000, 4))
    assert.equal(store.records().length, 3)
    assert.equal(store.records()[0].messageId, 'm-2')
    assert.equal(store.record({ ...record('simple', 30, 1000), outcome: 'error' }).recorded, false)

    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.equal(parsed.version, HISTORY_VERSION)
    assert.equal(parsed.records.length, 3)

    const reloaded = createHistoryStore(file)
    assert.equal(reloaded.summary().samples, 3)
    assert.equal(reloaded.summary().byComplexity.simple.count, 1)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('uses DSH_HOME for the default history path', () => {
  assert.equal(
    defaultHistoryPath({ DSH_HOME: 'C:\\custom-dsh' }, 'C:\\Users\\ignored'),
    path.join('C:\\custom-dsh', 'time-expectation', 'history.json'),
  )
  assert.equal(
    defaultHistoryPath({}, 'C:\\Users\\alice'),
    path.join('C:\\Users\\alice', '.dsh', 'time-expectation', 'history.json'),
  )
})
