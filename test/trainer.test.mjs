import assert from 'node:assert/strict'
import test from 'node:test'

import {
  FEATURE_NAMES,
  FEATURE_VERSION,
  isValidFeatureVector,
} from '../lib/features.js'
import {
  blendAlphaFor,
  eligibleTrainingSamples,
  predictCalibratedSeconds,
  trainCandidate,
} from '../lib/trainer.js'
import {
  fitMlpModel,
  isValidModel,
  predictResidual,
} from '../lib/tiny-mlp.js'
import { syntheticSamples } from './synthetic.mjs'

test('requires enough eligible completed samples before training', () => {
  const result = trainCandidate(syntheticSamples(20))
  assert.equal(result.accepted, false)
  assert.equal(result.reason, 'insufficient-samples')
  assert.equal(eligibleTrainingSamples([{ outcome: 'aborted' }, { outcome: 'completed', legacy: true }]).length, 0)
})

test('accepts a calibrated residual model only after two chronological validation folds beat both baselines', () => {
  const samples = syntheticSamples(80)
  const result = trainCandidate(samples, { now: 123456 })
  assert.equal(result.accepted, true, JSON.stringify(result.report))
  assert.equal(result.reason, 'accepted')
  assert.equal(isValidModel(result.model), true)
  assert.equal(result.model.featureVersion, FEATURE_VERSION)
  assert.equal(result.model.sampleCount, 80)
  assert.equal(result.model.trainedAt, 123456)
  assert.equal(result.report.folds.length, 2)
  assert.ok(result.report.folds.every((fold) => fold.passed))
  assert.ok(result.model.blendAlpha > 0.25 && result.model.blendAlpha <= 0.85)
  assert.ok(result.model.members.length === 3)

  const first = samples[0]
  const predicted = predictCalibratedSeconds(result.model, first.baseSeconds, first.features)
  assert.ok(Number.isFinite(predicted))
  assert.ok(predicted >= 5 && predicted <= 86400)

  const roundTripped = JSON.parse(JSON.stringify(result.model))
  assert.equal(isValidModel(roundTripped), true)
  assert.ok(Math.abs(
    predictResidual(result.model, first.features) - predictResidual(roundTripped, first.features),
  ) < 1e-12)
})

test('rejects a candidate that cannot beat the median baseline', () => {
  const samples = syntheticSamples(60).map((sample) => ({
    ...sample,
    baseSeconds: 300,
    actualSeconds: 300,
  }))
  const result = trainCandidate(samples)
  assert.equal(result.accepted, false)
  assert.equal(result.reason, 'validation-failed')
  assert.equal(result.report.folds.length, 2)
  assert.ok(result.report.folds.some((fold) => fold.passed === false))
})

test('fitMlpModel and prediction reject incompatible feature shapes', () => {
  const samples = syntheticSamples(50)
  const model = fitMlpModel(samples, { epochs: 5, seeds: [1, 2], hiddenSize: 6 })
  assert.equal(isValidModel(model), true)
  assert.equal(model.members.length, 2)
  assert.throws(() => predictResidual(model, [1, 2, 3]))
  assert.equal(isValidFeatureVector(samples[0].features), true)
  assert.ok(blendAlphaFor(40) <= blendAlphaFor(100))
  assert.ok(blendAlphaFor(200) <= 0.85)
})
