import fs from 'node:fs'
import path from 'node:path'

export const USAGE_FILE = 'usage.v1.jsonl'
export const DEFAULT_MAX_USAGE_RECORDS = 500

function nonNegativeInteger(value) {
  return Number.isFinite(value) && value >= 0 ? Math.round(value) : 0
}

function sorted(values) {
  return [...values].sort((a, b) => a - b)
}

function median(values) {
  if (values.length === 0) return null
  const list = sorted(values)
  const middle = Math.floor(list.length / 2)
  return list.length % 2 === 0 ? (list[middle - 1] + list[middle]) / 2 : list[middle]
}

function percentile(values, fraction) {
  if (values.length === 0) return null
  const list = sorted(values)
  return list[Math.min(list.length - 1, Math.floor((list.length - 1) * fraction))]
}

function normalizeEntry(entry) {
  const inputTokens = nonNegativeInteger(entry.inputTokens)
  const outputTokens = nonNegativeInteger(entry.outputTokens)
  const cacheReadTokens = nonNegativeInteger(entry.cacheReadTokens)
  const cacheWriteTokens = nonNegativeInteger(entry.cacheWriteTokens)
  const reasoningTokens = nonNegativeInteger(entry.reasoningTokens)
  const promptTokens = inputTokens + cacheReadTokens + cacheWriteTokens
  return {
    at: Number.isFinite(entry.at) ? entry.at : Date.now(),
    ok: entry.ok === true,
    provider: typeof entry.provider === 'string' ? entry.provider : '',
    model: typeof entry.model === 'string' ? entry.model : '',
    latencyMs: nonNegativeInteger(entry.latencyMs),
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    promptTokens,
    totalTokens: nonNegativeInteger(entry.totalTokens) || promptTokens + outputTokens,
    cacheReported: entry.cacheReported === true,
    errorCode: typeof entry.errorCode === 'string' ? entry.errorCode.slice(0, 80) : undefined,
  }
}

function loadEntries(filePath) {
  let raw
  try {
    raw = fs.readFileSync(filePath, 'utf8')
  } catch {
    return []
  }
  const entries = []
  for (const line of raw.split(/\r?\n/)) {
    if (line.trim() === '') continue
    try {
      const entry = JSON.parse(line)
      if (entry && typeof entry === 'object') entries.push(normalizeEntry(entry))
    } catch {
      /* skip a partial line left by an interrupted append */
    }
  }
  return entries
}

/** Durable, prompt-free usage accounting for the auxiliary estimator call. */
export function createUsageStore(filePath = path.join(process.cwd(), USAGE_FILE), options = {}) {
  const maxRecords = Number.isInteger(options.maxRecords) && options.maxRecords > 0
    ? options.maxRecords
    : DEFAULT_MAX_USAGE_RECORDS
  let entries = loadEntries(filePath).slice(-maxRecords)

  return {
    filePath,
    records: () => entries.slice(),
    record(input) {
      const entry = normalizeEntry(input)
      entries.push(entry)
      if (entries.length > maxRecords) entries = entries.slice(-maxRecords)
      try {
        fs.mkdirSync(path.dirname(filePath), { recursive: true })
        fs.appendFileSync(filePath, `${JSON.stringify(entry)}\n`, 'utf8')
      } catch {
        /* metrics are best-effort and must never block the task */
      }
      return entry
    },
    summary() {
      const successful = entries.filter((entry) => entry.ok)
      const promptCounts = successful.map((entry) => entry.promptTokens)
      const outputCounts = successful.map((entry) => entry.outputTokens)
      const withCache = successful.filter((entry) => entry.cacheReported)
      const promptTotal = successful.reduce((sum, entry) => sum + entry.promptTokens, 0)
      const cacheReadTotal = successful.reduce((sum, entry) => sum + entry.cacheReadTokens, 0)
      const cacheWriteTotal = successful.reduce((sum, entry) => sum + entry.cacheWriteTokens, 0)
      const cacheReported = withCache.length > 0
      return {
        calls: entries.length,
        successfulCalls: successful.length,
        failedCalls: entries.length - successful.length,
        cacheReported,
        cacheHitRate: cacheReported && promptTotal > 0
          ? Number((cacheReadTotal / promptTotal).toFixed(3))
          : null,
        totalPromptTokens: promptTotal,
        totalOutputTokens: successful.reduce((sum, entry) => sum + entry.outputTokens, 0),
        totalTokens: successful.reduce((sum, entry) => sum + entry.totalTokens, 0),
        cacheReadTokens: cacheReadTotal,
        cacheWriteTokens: cacheWriteTotal,
        medianPromptTokens: median(promptCounts),
        medianOutputTokens: median(outputCounts),
        p95OutputTokens: percentile(outputCounts, 0.95),
        medianLatencyMs: median(successful.map((entry) => entry.latencyMs)),
      }
    },
  }
}

export function usageEntryFromResult({ at, ok, provider, model, latencyMs, usage, errorCode }) {
  const raw = usage ?? {}
  return {
    at,
    ok,
    provider,
    model,
    latencyMs,
    inputTokens: raw.inputTokens,
    outputTokens: raw.outputTokens,
    cacheReadTokens: raw.cacheReadTokens,
    cacheWriteTokens: raw.cacheWriteTokens,
    reasoningTokens: raw.reasoningTokens,
    totalTokens: raw.totalTokens,
    cacheReported: raw.cacheReadTokens !== undefined || raw.cacheWriteTokens !== undefined,
    errorCode,
  }
}
