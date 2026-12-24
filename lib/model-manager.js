import fs from 'node:fs'
import path from 'node:path'
import { Worker } from 'node:worker_threads'

import { FEATURE_VERSION } from './features.js'
import { isValidModel, predictResidual } from './tiny-mlp.js'
import { TRAINER_DEFAULTS } from './trainer.js'

export const MODEL_FILE = 'model.v1.json'
export const PREVIOUS_MODEL_FILE = 'model.prev.json'
export const TRAINING_LOG_FILE = 'training-log.v1.jsonl'

function readModelFile(file) {
  try {
    const model = JSON.parse(fs.readFileSync(file, 'utf8'))
    return isValidModel(model) && model.featureVersion === FEATURE_VERSION ? model : null
  } catch {
    return null
  }
}

function writeJsonAtomic(file, value) {
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(temporary, `${JSON.stringify(value)}\n`, 'utf8')
  fs.renameSync(temporary, file)
}

function appendTrainingLog(file, entry) {
  try {
    fs.appendFileSync(file, `${JSON.stringify(entry)}\n`, 'utf8')
  } catch {
    /* a missing audit log must not disable calibration */
  }
}

function readLastAttemptCount(file) {
  let raw
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch {
    return null
  }
  const lines = raw.split(/\r?\n/).filter((line) => line.trim() !== '')
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      const entry = JSON.parse(lines[index])
      if (Number.isInteger(entry.samples)) return entry.samples
    } catch {
      /* skip a partial last line */
    }
  }
  return null
}

function publicModelInfo(model) {
  if (!model) return null
  return {
    modelVersion: model.modelVersion,
    featureVersion: model.featureVersion,
    sampleCount: model.sampleCount,
    hiddenSize: model.hiddenSize,
    members: model.members.length,
    blendAlpha: model.blendAlpha,
    trainedAt: model.trainedAt,
    validation: model.validation
      ? {
          medAPE: model.validation.medAPE,
          medianAbsLogError: model.validation.medianAbsLogError,
        }
      : null,
  }
}

/**
 * Owns the active residual model, background training and atomic rollback.
 * Training runs in a worker thread; prediction stays synchronous and local.
 */
export function createModelManager(options) {
  const dataDir = options.dataDir
  const modelFile = path.join(dataDir, MODEL_FILE)
  const previousModelFile = path.join(dataDir, PREVIOUS_MODEL_FILE)
  const trainingLogFile = path.join(dataDir, TRAINING_LOG_FILE)
  const autoTrain = options.autoTrain !== false
  const trainDelayMs = Number.isFinite(options.trainDelayMs) && options.trainDelayMs >= 0
    ? options.trainDelayMs
    : 2000
  const minNewSamples = Number.isInteger(options.minNewSamples) && options.minNewSamples > 0
    ? options.minNewSamples
    : 5
  const trainerOptions = { ...TRAINER_DEFAULTS, ...(options.trainerOptions ?? {}) }
  const logger = options.logger
  fs.mkdirSync(dataDir, { recursive: true })
  let model = readModelFile(modelFile) ?? readModelFile(previousModelFile)
  let lastAttemptCount = readLastAttemptCount(trainingLogFile)
  let timer
  let worker
  let disposed = false
  let trainingPromise = null

  function logWarning(message) {
    try {
      logger?.warn?.(message)
    } catch {
      /* logging must not affect training */
    }
  }

  function calibrate(baseSeconds, features) {
    if (!model) return null
    try {
      const residual = predictResidual(model, features)
      const alpha = Number.isFinite(model.blendAlpha) ? model.blendAlpha : 0
      const correction = Math.min(Math.log(10), Math.max(-Math.log(10), residual))
      const estimatedSeconds = Math.min(86400, Math.max(5, Math.round(baseSeconds * Math.exp(alpha * correction))))
      return {
        estimatedSeconds,
        residual,
        blendAlpha: alpha,
        modelVersion: model.modelVersion,
        modelSampleCount: model.sampleCount,
      }
    } catch {
      return null
    }
  }

  function finishAttempt(samplesCount, result, error) {
    let accepted = !error && result?.accepted === true
    let reason = error ? 'worker-error' : result?.reason
    if (!error && result?.accepted === true && isValidModel(result.model)) {
      try {
        if (model !== null) writeJsonAtomic(previousModelFile, model)
        writeJsonAtomic(modelFile, result.model)
        model = result.model
      } catch (saveError) {
        logWarning(`time-expectation: could not save calibrated model: ${saveError?.message ?? saveError}`)
        accepted = false
        reason = 'model-save-error'
      }
    } else if (accepted) {
      accepted = false
      reason = 'invalid-model'
    }
    const entry = error
      ? { at: Date.now(), samples: samplesCount, accepted: false, reason, error: String(error?.message ?? error) }
      : { at: Date.now(), samples: samplesCount, accepted, reason, report: result?.report }
    appendTrainingLog(trainingLogFile, entry)
    lastAttemptCount = samplesCount
  }

  function runTraining(samples) {
    if (disposed || worker) return trainingPromise ?? Promise.resolve(null)
    const snapshot = samples
      .filter((sample) => sample.legacy !== true && sample.featureVersion === FEATURE_VERSION)
      .map((sample) => ({
        at: sample.at,
        baseSeconds: sample.baseSeconds,
        actualSeconds: sample.actualSeconds,
        features: sample.features,
        outcome: sample.outcome,
        featureVersion: sample.featureVersion,
      }))
    const samplesCount = snapshot.length
    trainingPromise = new Promise((resolve) => {
      try {
        worker = new Worker(new URL('./train-worker.js', import.meta.url), {
          workerData: {
            samples: snapshot,
            options: { ...trainerOptions, now: Date.now() },
          },
        })
      } catch (error) {
        finishAttempt(samplesCount, null, error)
        worker = null
        resolve(null)
        return
      }

      let settled = false
      const settle = (result, error) => {
        if (settled) return
        settled = true
        finishAttempt(samplesCount, result, error)
        if (worker) {
          try {
            void worker.terminate()
          } catch {
            /* already gone */
          }
        }
        worker = null
        resolve(result ?? null)
      }
      worker.once('message', (message) => settle(message, null))
      worker.once('error', (error) => settle(null, error))
      worker.once('exit', (code) => {
        if (!settled) settle(null, new Error(`training worker exited with code ${code}`))
      })
    }).finally(() => {
      trainingPromise = null
    })
    return trainingPromise
  }

  function scheduleTraining(samples) {
    if (disposed || !autoTrain) return null
    if (timer !== undefined) return trainingPromise ?? null
    timer = setTimeout(() => {
      timer = undefined
      void runTraining(samples)
    }, trainDelayMs)
    timer.unref?.()
    return null
  }

  function maybeTrain(samples, force = false) {
    if (disposed) return null
    const count = Array.isArray(samples) ? samples.length : 0
    if (count < trainerOptions.minSamples) return null
    if (worker || trainingPromise) return null
    if (!force && lastAttemptCount !== null && count - lastAttemptCount < minNewSamples) return null
    if (!force && lastAttemptCount === null && !autoTrain) return null
    return scheduleTraining(samples)
  }

  return {
    modelFile,
    previousModelFile,
    trainingLogFile,
    current: () => model,
    info: () => publicModelInfo(model),
    calibrate,
    maybeTrain,
    runTraining,
    lastAttemptCount: () => lastAttemptCount,
    dispose() {
      disposed = true
      if (timer !== undefined) clearTimeout(timer)
      timer = undefined
      if (worker) {
        try {
          void worker.terminate()
        } catch {
          /* already gone */
        }
        worker = null
      }
    },
  }
}
