import {
  FEATURE_VERSION,
  isValidFeatureVector,
  shrunkResidualFor,
} from './features.js'
import { fitMlpModel, predictResidual } from './tiny-mlp.js'

export const TRAINER_DEFAULTS = Object.freeze({
  minSamples: 40,
  minTrain: 24,
  minTest: 8,
  foldCount: 2,
  maxSamples: 200,
  hiddenSize: 16,
  seeds: [11, 29, 47],
  epochs: 240,
  learningRate: 0.003,
  weightDecay: 0.01,
  huberDelta: 0.75,
  halfLife: 50,
  improvement: 0.05,
  maxBlend: 0.85,
})

function clamp(value, low, high) {
  return Math.min(high, Math.max(low, value))
}

function round(value, digits = 4) {
  return Number.isFinite(value) ? Number(value.toFixed(digits)) : null
}

function median(values) {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0
    ? (sorted[middle - 1] + sorted[middle]) / 2
    : sorted[middle]
}

export function eligibleTrainingSamples(samples) {
  return (Array.isArray(samples) ? samples : []).filter((sample) => sample !== null
    && typeof sample === 'object'
    && sample.outcome === 'completed'
    && sample.legacy !== true
    && sample.featureVersion === FEATURE_VERSION
    && isValidFeatureVector(sample.features)
    && Number.isFinite(sample.baseSeconds)
    && sample.baseSeconds > 0
    && Number.isFinite(sample.actualSeconds)
    && sample.actualSeconds > 0
    && Number.isFinite(sample.at))
    .sort((a, b) => a.at - b.at)
}

export function blendAlphaFor(sampleCount, config = TRAINER_DEFAULTS) {
  const scaled = clamp((sampleCount - config.minTrain) / 126, 0, 1)
  return Math.min(config.maxBlend ?? 0.85, 0.25 + 0.6 * scaled)
}

export function predictCalibratedSeconds(model, baseSeconds, features) {
  const base = clamp(Number(baseSeconds) || 1, 5, 86400)
  const residual = predictResidual(model, features)
  const alpha = Number.isFinite(model.blendAlpha) ? model.blendAlpha : 0
  const correction = clamp(residual, -Math.log(10), Math.log(10))
  return clamp(base * Math.exp(alpha * correction), 5, 86400)
}

function metricsFor(samples, predictSeconds) {
  const logErrors = []
  const absolutePercentageErrors = []
  for (const sample of samples) {
    const predicted = clamp(predictSeconds(sample), 5, 86400)
    const actual = Math.max(1, sample.actualSeconds)
    if (!Number.isFinite(predicted)) continue
    logErrors.push(Math.abs(Math.log(predicted / actual)))
    absolutePercentageErrors.push(Math.abs(predicted - actual) / actual * 100)
  }
  return {
    count: logErrors.length,
    medianAbsLogError: median(logErrors),
    medAPE: median(absolutePercentageErrors),
  }
}

function describeMetrics(metrics) {
  return {
    ...metrics,
    medianAbsLogError: round(metrics.medianAbsLogError, 5),
    medAPE: round(metrics.medAPE, 2),
  }
}

/**
 * Train two rolling-origin candidates and compare each against both
 * LLM-only and median-calibrated baselines. Only an accepted candidate is
 * returned for final refitting on all usable samples.
 */
export function trainCandidate(samples, options = {}) {
  const config = { ...TRAINER_DEFAULTS, ...options }
  const eligible = eligibleTrainingSamples(samples)
  if (eligible.length < config.minSamples) {
    return {
      accepted: false,
      reason: 'insufficient-samples',
      report: { samples: eligible.length, required: config.minSamples },
    }
  }

  const usable = eligible.slice(-config.maxSamples)
  const count = usable.length
  const rawTestSize = Math.max(config.minTest, Math.floor(count * 0.2))
  const testSize = Math.min(rawTestSize, Math.floor((count - config.minTrain) / config.foldCount))
  if (testSize < config.minTest || count < config.minTrain + config.foldCount * testSize) {
    return {
      accepted: false,
      reason: 'insufficient-validation-samples',
      report: { samples: count, required: config.minSamples },
    }
  }

  const folds = []
  for (let fold = 0; fold < config.foldCount; fold += 1) {
    const end = count - fold * testSize
    const start = end - testSize
    folds.push({ train: usable.slice(0, start), test: usable.slice(start, end) })
  }

  const foldReports = []
  for (let index = 0; index < folds.length; index += 1) {
    const { train, test } = folds[index]
    let candidateModel
    try {
      candidateModel = fitMlpModel(train, {
        hiddenSize: config.hiddenSize,
        seeds: config.seeds,
        epochs: config.epochs,
        learningRate: config.learningRate,
        weightDecay: config.weightDecay,
        huberDelta: config.huberDelta,
        halfLife: config.halfLife,
      })
      candidateModel.blendAlpha = blendAlphaFor(train.length, config)
    } catch (error) {
      return {
        accepted: false,
        reason: 'training-error',
        report: { samples: count, error: String(error?.message ?? error) },
      }
    }

    const llm = metricsFor(test, (sample) => sample.baseSeconds)
    const medianBaseline = metricsFor(test, (sample) => {
      const residual = shrunkResidualFor(train, sample.complexity)
      return sample.baseSeconds * Math.exp(residual)
    })
    const candidate = metricsFor(test, (sample) => predictCalibratedSeconds(candidateModel, sample.baseSeconds, sample.features))
    const bestBaselineLog = Math.min(llm.medianAbsLogError, medianBaseline.medianAbsLogError)
    const bestBaselineApe = Math.min(llm.medAPE, medianBaseline.medAPE)
    const improvementTarget = 1 - config.improvement
    const passed = [candidate.medianAbsLogError, candidate.medAPE, bestBaselineLog, bestBaselineApe].every(Number.isFinite)
      && bestBaselineLog > 0
      && bestBaselineApe > 0
      && candidate.medianAbsLogError <= bestBaselineLog * improvementTarget
      && candidate.medAPE <= bestBaselineApe * improvementTarget

    foldReports.push({
      fold: index,
      trainSamples: train.length,
      testSamples: test.length,
      blendAlpha: round(candidateModel.blendAlpha, 4),
      passed,
      llm: describeMetrics(llm),
      medianCalibration: describeMetrics(medianBaseline),
      candidate: describeMetrics(candidate),
    })
  }

  if (!foldReports.every((fold) => fold.passed)) {
    return {
      accepted: false,
      reason: 'validation-failed',
      report: { samples: count, folds: foldReports },
    }
  }

  let finalModel
  try {
    finalModel = fitMlpModel(usable, {
      hiddenSize: config.hiddenSize,
      seeds: config.seeds,
      epochs: config.epochs,
      learningRate: config.learningRate,
      weightDecay: config.weightDecay,
      huberDelta: config.huberDelta,
      halfLife: config.halfLife,
    })
  } catch (error) {
    return {
      accepted: false,
      reason: 'training-error',
      report: { samples: count, error: String(error?.message ?? error) },
    }
  }
  finalModel.blendAlpha = blendAlphaFor(usable.length, config)
  finalModel.trainedAt = Number.isFinite(options.now) ? options.now : Date.now()
  finalModel.sampleCount = usable.length
  finalModel.lastTrainingAt = finalModel.trainedAt
  finalModel.featureVersion = FEATURE_VERSION
  finalModel.validation = {
    improvement: config.improvement,
    folds: foldReports,
    medianAbsLogError: round(median(foldReports.map((fold) => fold.candidate.medianAbsLogError)), 5),
    medAPE: round(median(foldReports.map((fold) => fold.candidate.medAPE)), 2),
  }
  return {
    accepted: true,
    reason: 'accepted',
    model: finalModel,
    report: {
      samples: count,
      trainSamples: usable.length,
      folds: foldReports,
      blendAlpha: round(finalModel.blendAlpha, 4),
      validation: finalModel.validation,
    },
  }
}
