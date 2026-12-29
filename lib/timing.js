/**
 * Active-time accounting for one task. Wall time runs from the end of the
 * estimator call to turn/end. Blocking waits include user decisions (question
 * answers and approvals, reported through agent/paused and agent/resumed) and
 * network retry backoff (reported through llm/retry and llm/retry-started).
 * Multiple waits may overlap, so elapsed time is measured from the first
 * active wait until the last one settles.
 */

export function createWaitTracker() {
  return {
    activeIds: new Set(),
    startedAt: null,
    elapsedMs: 0,
  }
}

export function beginBlockingWait(record, waitId, now = Date.now()) {
  if (!record || record.status === 'done' || record.startedAt === null) return false
  if (typeof waitId !== 'string' || waitId === '') return false
  if (!record.blockingWaits) record.blockingWaits = createWaitTracker()
  const waits = record.blockingWaits
  if (waits.activeIds.has(waitId)) return false
  if (waits.activeIds.size === 0) waits.startedAt = now
  waits.activeIds.add(waitId)
  return true
}

export function endBlockingWait(record, waitId, now = Date.now()) {
  if (!record || record.status === 'done' || !record.blockingWaits) return false
  const waits = record.blockingWaits
  if (!waits.activeIds.has(waitId)) return false
  waits.activeIds.delete(waitId)
  if (waits.activeIds.size === 0) {
    if (waits.startedAt !== null) {
      waits.elapsedMs += Math.max(0, now - waits.startedAt)
    }
    waits.startedAt = null
  }
  return true
}

export function finishTaskTiming(record, endedAt = Date.now()) {
  const startedAt = record.startedAt ?? record.createdAt
  const wallMs = Math.max(0, endedAt - startedAt)
  const waits = record.blockingWaits
  let waitingMs = waits?.elapsedMs ?? 0
  if (waits?.startedAt !== null && waits?.startedAt !== undefined) {
    waitingMs += Math.max(0, endedAt - waits.startedAt)
  }
  waitingMs = Math.min(wallMs, Math.max(0, waitingMs))
  return {
    wallMs: Math.round(wallMs),
    waitingMs: Math.round(waitingMs),
    actualMs: Math.max(0, Math.round(wallMs - waitingMs)),
  }
}

/**
 * Stable identity for one provider retry wait. The DSH retry plugin keeps a
 * retryId across a retry chain and increments `retry` for each backoff.
 * @param data - llm/retry or llm/retry-started event payload.
 * @returns an opaque wait id, or null when the payload cannot identify a retry.
 */
export function networkRetryWaitId(data) {
  if (typeof data?.retryId !== 'string' || data.retryId === '') return null
  if (!Number.isInteger(data.retry)) return null
  return `network-retry:${data.retryId}:${data.retry}`
}
