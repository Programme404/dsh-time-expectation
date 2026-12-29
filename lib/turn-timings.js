import fs from 'node:fs'
import path from 'node:path'

export const TURN_TIMINGS_FILE = 'turn-timings.v1.jsonl'
export const TURN_TIMING_SCHEMA = 1
const MAX_RECORDS_PER_SESSION = 1000

/** Turn endings whose DSH process row keeps the elapsed duration label. */
export const DURATION_OUTCOMES = new Set([
  'completed',
  'blocked',
  'max-tokens',
  'forked',
])

function normalize(input, schema = TURN_TIMING_SCHEMA) {
  if (input === null || typeof input !== 'object') return null
  if (typeof input.sessionId !== 'string' || input.sessionId === '') return null
  if (!Number.isInteger(input.turn) || input.turn < 0) return null
  if (!DURATION_OUTCOMES.has(input.outcome)) return null
  if (!Number.isFinite(input.wallMs) || input.wallMs < 0) return null
  if (!Number.isFinite(input.waitingMs) || input.waitingMs <= 0) return null
  const wallMs = Math.max(0, Math.round(input.wallMs))
  const waitingMs = Math.min(wallMs, Math.round(input.waitingMs))
  if (waitingMs <= 0) return null
  return {
    schema,
    sessionId: input.sessionId,
    turn: input.turn,
    at: Number.isFinite(input.at) ? input.at : Date.now(),
    wallMs,
    waitingMs,
    actualMs: Math.max(0, wallMs - waitingMs),
    outcome: input.outcome,
  }
}

function recordKey(record) {
  return `${record.sessionId}\u0000${record.turn}`
}

/**
 * Append-only per-turn waits that are needed to annotate DSH's completion row.
 * Only turns with a blocking wait and a duration-bearing ending are stored.
 */
export function createTurnTimingStore(dataDir) {
  const file = path.join(dataDir, TURN_TIMINGS_FILE)
  const records = new Map()

  try {
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/)
    for (const line of lines) {
      if (line.trim() === '') continue
      let parsed
      try {
        parsed = JSON.parse(line)
      } catch {
        continue
      }
      if (parsed?.schema !== TURN_TIMING_SCHEMA) continue
      const normalized = normalize(parsed)
      if (normalized !== null) records.set(recordKey(normalized), normalized)
    }
  } catch {
    /* first run has no data file */
  }

  return {
    record(input) {
      if (input?.schema !== undefined && input.schema !== TURN_TIMING_SCHEMA) return false
      const normalized = normalize(input)
      if (normalized === null) return false
      const key = recordKey(normalized)
      if (records.has(key)) return false
      fs.mkdirSync(dataDir, { recursive: true })
      fs.appendFileSync(file, `${JSON.stringify(normalized)}\n`, 'utf8')
      records.set(key, normalized)
      return true
    },
    forSession(sessionId, limit = MAX_RECORDS_PER_SESSION) {
      const rows = []
      for (const record of records.values()) {
        if (record.sessionId === sessionId) rows.push(record)
      }
      rows.sort((left, right) => left.turn - right.turn)
      return limit === Infinity ? rows : rows.slice(-Math.max(0, limit))
    },
  }
}
