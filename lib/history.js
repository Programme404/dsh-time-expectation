import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const HISTORY_VERSION = 1
export const DEFAULT_HISTORY_WINDOW = 40
export const DEFAULT_MAX_RECORDS = 200

export function defaultHistoryPath(env = process.env, homeDir = os.homedir()) {
  const root = typeof env.DSH_HOME === 'string' && env.DSH_HOME.trim() !== ''
    ? env.DSH_HOME
    : path.join(homeDir, '.dsh')
  return path.join(root, 'time-expectation', 'history.json')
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

function validRecord(record) {
  return record !== null
    && typeof record === 'object'
    && record.outcome === 'completed'
    && Number.isFinite(record.estimatedSeconds)
    && record.estimatedSeconds > 0
    && Number.isFinite(record.actualMs)
    && record.actualMs >= 0
}

function normalizeRecord(record) {
  const actualSeconds = Math.max(1, Math.round(record.actualMs / 1000))
  const ratio = actualSeconds / record.estimatedSeconds
  const errorPercent = Math.abs(actualSeconds - record.estimatedSeconds) / Math.max(1, actualSeconds) * 100
  return {
    at: Number.isFinite(record.at) ? record.at : Date.now(),
    messageId: typeof record.messageId === 'string' ? record.messageId : null,
    complexity: typeof record.complexity === 'string' ? record.complexity : null,
    estimatedSeconds: Math.round(record.estimatedSeconds),
    actualMs: Math.max(0, Math.round(record.actualMs)),
    actualSeconds,
    chars: Number.isFinite(record.chars) ? Math.max(0, Math.round(record.chars)) : 0,
    outcome: 'completed',
    ratio: Number(ratio.toFixed(3)),
    errorPercent: Number(errorPercent.toFixed(1)),
  }
}

/** Summary sent back to the estimator and exposed to the Web UI. */
export function summarizeHistory(records, windowSize = DEFAULT_HISTORY_WINDOW) {
  const completed = (Array.isArray(records) ? records : []).filter(validRecord).map(normalizeRecord)
  const recent = completed.slice(-Math.max(1, windowSize))
  const empty = {
    samples: completed.length,
    window: recent.length,
    medianActualSeconds: null,
    medianRatio: null,
    medianErrorPercent: null,
    byComplexity: {},
    recent: [],
  }
  if (recent.length === 0) return empty

  const byComplexity = {}
  for (const complexity of ['simple', 'moderate', 'complex', 'very_complex']) {
    const rows = recent.filter((record) => record.complexity === complexity)
    if (rows.length === 0) continue
    byComplexity[complexity] = {
      count: rows.length,
      medianActualSeconds: Math.round(median(rows.map((record) => record.actualSeconds))),
      medianRatio: rounded(median(rows.map((record) => record.ratio))),
    }
  }

  return {
    samples: completed.length,
    window: recent.length,
    medianActualSeconds: Math.round(median(recent.map((record) => record.actualSeconds))),
    medianRatio: rounded(median(recent.map((record) => record.ratio))),
    medianErrorPercent: rounded(median(recent.map((record) => record.errorPercent)), 1),
    byComplexity,
    recent: recent.slice(-5).map((record) => ({
      complexity: record.complexity,
      estimatedSeconds: record.estimatedSeconds,
      actualSeconds: record.actualSeconds,
      ratio: rounded(record.ratio),
    })),
  }
}

function readHistoryFile(filePath) {
  let parsed
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'))
  } catch {
    return []
  }
  const records = parsed?.version === HISTORY_VERSION && Array.isArray(parsed.records)
    ? parsed.records
    : []
  return records.filter(validRecord).map(normalizeRecord)
}

function writeHistoryFile(filePath, records) {
  const directory = path.dirname(filePath)
  fs.mkdirSync(directory, { recursive: true })
  const temporary = `${filePath}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(temporary, `${JSON.stringify({ version: HISTORY_VERSION, records }, null, 2)}\n`, 'utf8')
  fs.renameSync(temporary, filePath)
}

/** Durable task-duration history, kept in memory and written atomically after each completed task. */
export function createHistoryStore(filePath = defaultHistoryPath(), options = {}) {
  const maxRecords = Number.isInteger(options.maxRecords) && options.maxRecords > 0
    ? options.maxRecords
    : DEFAULT_MAX_RECORDS
  let records = readHistoryFile(filePath)

  return {
    filePath,
    records: () => records.slice(),
    summary: (windowSize = DEFAULT_HISTORY_WINDOW) => summarizeHistory(records, windowSize),
    record(record) {
      if (!validRecord(record)) return { recorded: false, persisted: false }
      records.push(normalizeRecord(record))
      if (records.length > maxRecords) records = records.slice(-maxRecords)
      try {
        writeHistoryFile(filePath, records)
      } catch (error) {
        // Keep the in-memory data for the current process; persistence can be retried by the next record.
        return { recorded: true, persisted: false, error }
      }
      return { recorded: true, persisted: true }
    },
  }
}
