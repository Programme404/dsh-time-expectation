import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  MODEL_FILE,
  TRAINING_LOG_FILE,
  createModelManager,
} from '../lib/model-manager.js'
import { createHistoryStore } from '../lib/history.js'
import { syntheticSamples } from './synthetic.mjs'

test('trains in a worker, saves an accepted snapshot, and reloads it for calibration', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'time-model-manager-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const history = createHistoryStore(dir)
  const samples = syntheticSamples(80)
  for (const sample of samples) assert.equal(history.record(sample), true)

  const manager = createModelManager({ dataDir: dir, autoTrain: false })
  t.after(() => manager.dispose())
  assert.equal(manager.info(), null)

  const result = await manager.runTraining(history.trainingRecords())
  assert.equal(result.accepted, true, JSON.stringify(result.report))
  assert.equal(manager.info().sampleCount, 80)
  assert.equal(fs.existsSync(path.join(dir, MODEL_FILE)), true)
  assert.equal(fs.existsSync(path.join(dir, TRAINING_LOG_FILE)), true)

  const calibrated = manager.calibrate(samples[0].baseSeconds, samples[0].features)
  assert.ok(calibrated !== null)
  assert.ok(Number.isFinite(calibrated.estimatedSeconds))
  assert.equal(calibrated.modelSampleCount, 80)

  const reloaded = createModelManager({ dataDir: dir, autoTrain: false })
  t.after(() => reloaded.dispose())
  assert.equal(reloaded.info().sampleCount, 80)
  assert.ok(reloaded.calibrate(samples[0].baseSeconds, samples[0].features).estimatedSeconds > 0)
  assert.equal(reloaded.lastAttemptCount(), 80)
})
