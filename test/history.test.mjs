import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  FEATURE_NAMES,
  FEATURE_VERSION,
} from '../lib/features.js'
import {
  SAMPLE_FILE,
  createHistoryStore,
  defaultDataDir,
  expandDshHome,
  summarizeHistory,
} from '../lib/history.js'

function features() {
  return FEATURE_NAMES.map((_, index) => index / 10)
}

function sample(overrides = {}) {
  return {
    messageId: 'message-1',
    at: 1000,
    baseSeconds: 300,
    actualMs: 150000,
    wallMs: 180000,
    waitingMs: 30000,
    actualSeconds: 150,
    complexity: 'complex',
    chars: 50,
    outcome: 'completed',
    features: features(),
    featureVersion: FEATURE_VERSION,
    calibrationSource: 'llm-base',
    ...overrides,
  }
}

test('appends completed samples, deduplicates message ids and reloads JSONL', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'time-history-'))
  const store = createHistoryStore(dir)
  assert.equal(store.record(sample()), true)
  assert.equal(store.record(sample()), false)
  assert.equal(store.record(sample({ messageId: 'bad', features: [1, 2, 3] })), false)
  assert.equal(store.records().length, 1)
  assert.equal(store.trainingRecords().length, 1)
  assert.equal(fs.existsSync(path.join(dir, SAMPLE_FILE)), true)

  const reloaded = createHistoryStore(dir)
  assert.equal(reloaded.records().length, 1)
  assert.equal(reloaded.records()[0].actualSeconds, 150)
  assert.equal(reloaded.records()[0].wallMs, 180000)
  assert.equal(reloaded.records()[0].waitingMs, 30000)
  assert.equal(reloaded.trainingRecords().length, 1)
  assert.ok(reloaded.summary().medianRatio > 0)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('migrates legacy history.json for statistics but never trains on it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'time-history-'))
  fs.writeFileSync(path.join(dir, 'history.json'), JSON.stringify({
    version: 1,
    records: [
      {
        at: 1,
        messageId: 'old-1',
        complexity: 'complex',
        estimatedSeconds: 720,
        actualMs: 120000,
        actualSeconds: 120,
        chars: 67,
        outcome: 'completed',
      },
      {
        at: 2,
        messageId: 'old-2',
        complexity: 'moderate',
        estimatedSeconds: 240,
        actualMs: 240000,
        actualSeconds: 240,
        chars: 16,
        outcome: 'completed',
      },
    ],
  }))
  const store = createHistoryStore(dir)
  assert.equal(store.records().length, 2)
  assert.equal(store.records()[0].legacy, true)
  assert.equal(store.trainingRecords().length, 0)
  assert.equal(store.summary().samples, 2)
  assert.equal(store.record(sample({ messageId: 'new-1' })), true)
  assert.equal(store.trainingRecords().length, 1)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('summarizes latency ratios and by-complexity medians over the recent window', () => {
  const records = [
    sample({ messageId: 'a', at: 1, complexity: 'simple', actualSeconds: 100 }),
    sample({ messageId: 'b', at: 2, complexity: 'complex', actualSeconds: 150 }),
    sample({ messageId: 'c', at: 3, complexity: 'complex', actualSeconds: 240 }),
  ]
  const summary = summarizeHistory(records, 2)
  assert.equal(summary.samples, 3)
  assert.equal(summary.window, 2)
  assert.equal(summary.medianActualSeconds, 195)
  assert.equal(summary.medianRatio, 0.65)
  assert.equal(summary.byComplexity.complex.count, 2)
  assert.equal(summary.byComplexity.simple, undefined)
  assert.equal(summary.recent.length, 2)
})

test('uses DSH_HOME for the default data directory', () => {
  assert.equal(
    defaultDataDir({ DSH_HOME: 'C:\\dsh-home' }, 'C:\\Users\\demo'),
    path.join('C:\\dsh-home', 'time-expectation'),
  )
})

test('expands the documented DSH_HOME placeholder in configured paths', () => {
  const env = { DSH_HOME: 'C:\\dsh-home' }
  assert.equal(expandDshHome('$DSH_HOME/time-expectation', env), 'C:\\dsh-home/time-expectation')
  assert.equal(expandDshHome('${DSH_HOME}/cache', env), 'C:\\dsh-home/cache')
  assert.equal(
    expandDshHome('$DSH_HOME/time-expectation', {}, 'C:\\Users\\demo'),
    `${path.join('C:\\Users\\demo', '.dsh')}/time-expectation`,
  )
  assert.equal(expandDshHome('relative/path', env), 'relative/path')
  assert.equal(expandDshHome(undefined, env), undefined)
})
