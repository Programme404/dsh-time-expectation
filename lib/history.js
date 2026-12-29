import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { FEATURE_VERSION, isValidFeatureVector } from './features.js'

export const SAMPLE_FILE = 'samples.v1.jsonl'
export const LEGACY_FILE = 'history.json'
export const SAMPLE_SCHEMA = 1

function dshHomeDir(env = process.env, homeDir = os.homedir()) {
  return typeof env.DSH_HOME === 'string' && env.DSH_HOME.trim() !== ''
    ? env.DSH_HOME
    : path.join(homeDir, '.dsh')
}

export function defaultDataDir(env = process.env, homeDir = os.homedir()) {
  return path.join(dshHomeDir(env, homeDir), 'time-expectation')
}

/**
 * Expand the documented $DSH_HOME placeholder in configured paths so a copied
 * config keeps working. Both $DSH_HOME and ${DSH_HOME} are accepted.
 */
export function expandDshHome(value, env = process.env, homeDir = os.homedir()) {
  if (typeof value !== 'string') return value
  const root = dshHomeDir(env, homeDir)
  return value.replace(/\$\{DSH_HOME\}|\$DSH_HOME/g, () => root)
}

function validHistoryRecord(record) {
  return record !== null
    && typeof record === 'object'
    && record.outcome === 'completed'
    && Number.isFinite(record.baseSeconds)
    && record.baseSeconds > 0
    && Number.isFinite(record.actualSeconds)
    && record.actualSeconds > 0
}

function median(values) {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0
    ? (sorted[middle - 1] + sorted[middle]) / 2
    : sorted[middle]
}

function rounded(value, digits = 2) {
  return value === null ? null : Number(value.toFixed(digits))
}

function normalizeForSummary(record) {
  return {
    at: Number.isFinite(record.at) ? record.at : Date.now(),
    messageId: typeof record.messageId === 'string' ? record.messageId : null,
    complexity: typeof record.complexity === 'string' ? record.complexity : null,
    baseSeconds: record.baseSeconds,
    actualSeconds: record.actualSeconds,
    actualMs: Number.isFinite(record.actualMs) ? Math.max(0, Math.round(record.actualMs)) : Math.round(record.actualSeconds * 1000),
    chars: Number.isFinite(record.chars) ? Math.max(0, Math.round(record.chars)) : 0,
    outcome: 'completed',
    legacy: record.legacy === true,
  }
}

/** Compact statistics for the UI and the pre-model fallback. */
export function summarizeHistory(records, windowSize = 40) {
  const completed = (Array.isArray(records) ? records : [])
    .filter(validHistoryRecord)
    .map(normalizeForSummary)
  const recent = completed.slice(-Math.max(1, windowSize))
  if (recent.length === 0) {
    return {
      samples: completed.length,
      window: 0,
      medianActualSeconds: null,
      medianRatio: null,
      medianLogRatio: null,
      medianErrorPercent: null,
      byComplexity: {},
      recent: [],
    }
  }

  const ratios = recent.map((record) => record.actualSeconds / record.baseSeconds)
  const logRatios = ratios.map((ratio) => Math.log(ratio))
  const errors = recent.map((record) => Math.abs(record.actualSeconds - record.baseSeconds) / record.actualSeconds * 100)
  const byComplexity = {}
  for (const complexity of ['simple', 'moderate', 'complex', 'very_complex']) {
    const rows = recent.filter((record) => record.complexity === complexity)
    if (rows.length === 0) continue
    const rowRatios = rows.map((record) => record.actualSeconds / record.baseSeconds)
    byComplexity[complexity] = {
      count: rows.length,
      medianActualSeconds: Math.round(median(rows.map((record) => record.actualSeconds))),
      medianRatio: rounded(median(rowRatios)),
      medianLogRatio: rounded(median(rowRatios.map((ratio) => Math.log(ratio)))),
    }
  }

  return {
    samples: completed.length,
    window: recent.length,
    medianActualSeconds: Math.round(median(recent.map((record) => record.actualSeconds))),
    medianRatio: rounded(median(ratios)),
    medianLogRatio: rounded(median(logRatios)),
    medianErrorPercent: rounded(median(errors), 1),
    byComplexity,
    recent: recent.slice(-5).map((record) => ({
      complexity: record.complexity,
      baseSeconds: record.baseSeconds,
      actualSeconds: record.actualSeconds,
      ratio: rounded(record.actualSeconds / record.baseSeconds),
    })),
  }
}

function readSamples(file) {
  let raw
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch {
    return []
  }
  const records = []
  for (const line of raw.split(/\r?\n/)) {
    if (line.trim() === '') continue
    try {
      const record = JSON.parse(line)
      if (validHistoryRecord(record)) records.push(record)
    } catch {
      /* skip a partial line left by an interrupted append */
    }
  }
  return records
}

function legacySamples(legacyFile) {
  let parsed
  try {
    parsed = JSON.parse(fs.readFileSync(legacyFile, 'utf8'))
  } catch {
    return []
  }
  if (parsed?.version !== 1 || !Array.isArray(parsed.records)) return []
  return parsed.records
    .filter((record) => validHistoryRecord({
      ...record,
      baseSeconds: record.estimatedSeconds,
      actualSeconds: Number.isFinite(record.actualSeconds)
        ? record.actualSeconds
        : Math.max(1, Math.round((record.actualMs ?? 0) / 1000)),
    }))
    .map((record) => ({
      schema: 0,
      legacy: true,
      messageId: record.messageId,
      at: record.at,
      baseSeconds: record.estimatedSeconds,
      actualMs: record.actualMs,
      actualSeconds: record.actualSeconds ?? Math.max(1, Math.round(record.actualMs / 1000)),
      complexity: record.complexity,
      chars: record.chars,
      outcome: 'completed',
    }))
}

/**
 * Append-only samples plus the old history.json migration. Old records lack
 * prediction-time features, so they contribute to statistics but never train
 * the neural calibrator.
 */
export function createHistoryStore(dataDir, options = {}) {
  fs.mkdirSync(dataDir, { recursive: true })
  const sampleFile = path.join(dataDir, SAMPLE_FILE)
  const legacyFile = path.join(dataDir, LEGACY_FILE)
  let samples = readSamples(sampleFile)

  if (samples.length === 0 && options.migrateLegacy !== false) {
    const legacy = legacySamples(legacyFile)
    if (legacy.length > 0) {
      const text = `${legacy.map((record) => JSON.stringify(record)).join('\n')}\n`
      fs.writeFileSync(sampleFile, text, 'utf8')
      samples = legacy
    }
  }

  samples.sort((a, b) => (a.at ?? 0) - (b.at ?? 0))
  const knownIds = new Set(samples.map((record) => record.messageId).filter(Boolean))

  return {
    dataDir,
    sampleFile,
    legacyFile,
    records: () => samples.slice(),
    trainingRecords(featureVersion = FEATURE_VERSION) {
      return samples.filter((record) => record.legacy !== true
        && record.featureVersion === featureVersion
        && isValidFeatureVector(record.features))
    },
    record(sample) {
      if (!validHistoryRecord(sample)) return false
      if (typeof sample.messageId !== 'string' || sample.messageId === '') return false
      if (knownIds.has(sample.messageId)) return false
      if (sample.legacy !== true
        && (sample.featureVersion !== FEATURE_VERSION || !isValidFeatureVector(sample.features))) return false

      const entry = {
        schema: SAMPLE_SCHEMA,
        messageId: sample.messageId,
        at: Number.isFinite(sample.at) ? sample.at : Date.now(),
        baseSeconds: sample.baseSeconds,
        actualMs: Math.max(0, Math.round(sample.actualMs ?? sample.actualSeconds * 1000)),
        wallMs: Math.max(0, Math.round(Number.isFinite(sample.wallMs)
          ? sample.wallMs
          : (sample.actualMs ?? sample.actualSeconds * 1000) + (Number.isFinite(sample.waitingMs) ? sample.waitingMs : 0))),
        waitingMs: Number.isFinite(sample.waitingMs) ? Math.max(0, Math.round(sample.waitingMs)) : 0,
        actualSeconds: sample.actualSeconds,
        complexity: sample.complexity,
        chars: sample.chars,
        outcome: 'completed',
        features: sample.features,
        featureVersion: sample.featureVersion,
        calibrationSource: sample.calibrationSource,
      }
      fs.appendFileSync(sampleFile, `${JSON.stringify(entry)}\n`, 'utf8')
      samples.push(entry)
      knownIds.add(entry.messageId)
      return true
    },
    summary(windowSize = 40) {
      return summarizeHistory(samples, windowSize)
    },
  }
}
