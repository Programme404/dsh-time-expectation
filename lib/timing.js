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
  if (!record || record.status === 'done' || record.status === 'paused' || record.startedAt === null) return false
  if (typeof waitId !== 'string' || waitId === '') return false
  if (!record.blockingWaits) record.blockingWaits = createWaitTracker()
  const waits = record.blockingWaits
  if (waits.activeIds.has(waitId)) return false
  if (waits.activeIds.size === 0) waits.startedAt = now
  waits.activeIds.add(waitId)
  return true
}

export function endBlockingWait(record, waitId, now = Date.now()) {
  if (!record || record.status === 'done' || record.status === 'paused' || !record.blockingWaits) return false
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

function segmentTiming(record, endedAt) {
  const startedAt = record.startedAt ?? record.createdAt
  const wallMs = Math.max(0, endedAt - startedAt)
  const waits = record.blockingWaits
  let waitingMs = waits?.elapsedMs ?? 0
  if (waits?.startedAt !== null && waits?.startedAt !== undefined) {
    waitingMs += Math.max(0, endedAt - waits.startedAt)
  }
  waitingMs = Math.min(wallMs, Math.max(0, waitingMs))
  return { wallMs, waitingMs }
}

/**
 * Total task timing across every active segment. Manual pauses finalize the
 * current segment with {@link checkpointTaskTiming}; the next segment starts
 * again after `startedAt` is reset, while the paused interval is never added.
 */
export function finishTaskTiming(record, endedAt = Date.now()) {
  const segment = segmentTiming(record, endedAt)
  const accumulated = record.accumulatedTiming
  const priorWall = Number.isFinite(accumulated?.wallMs) ? accumulated.wallMs : 0
  const priorWaiting = Number.isFinite(accumulated?.waitingMs) ? Math.max(0, accumulated.waitingMs) : 0
  const wallMs = segment.wallMs + priorWall
  const waitingMs = Math.min(wallMs, Math.max(0, segment.waitingMs + priorWaiting))
  return {
    wallMs: Math.round(wallMs),
    waitingMs: Math.round(waitingMs),
    actualMs: Math.max(0, Math.round(wallMs - waitingMs)),
  }
}

function accumulatedActualMs(accumulated) {
  const wallMs = Number.isFinite(accumulated?.wallMs) ? Math.max(0, accumulated.wallMs) : 0
  const waitingMs = Number.isFinite(accumulated?.waitingMs)
    ? Math.min(wallMs, Math.max(0, accumulated.waitingMs))
    : 0
  return Math.round(wallMs - waitingMs)
}

/**
 * Active time already spent on the current task, used by the composer's
 * remaining-minute display. Blocking waits and paused intervals are excluded;
 * once the task is done this equals its recorded actualMs.
 */
export function currentElapsedMs(record, now = Date.now()) {
  if (!record) return 0
  if (record.status === 'done') {
    return Number.isFinite(record.actualMs) ? Math.max(0, Math.round(record.actualMs)) : 0
  }
  if (record.status === 'paused'
    || record.startedAt === null
    || record.startedAt === undefined) {
    return accumulatedActualMs(record.accumulatedTiming)
  }
  return finishTaskTiming(record, now).actualMs
}

/**
 * Freeze one active timing segment into `accumulatedTiming` and clear its
 * state, so a later resume starts a fresh segment with fresh wait ids.
 * @returns false when there is no started active segment to freeze.
 */
export function checkpointTaskTiming(record, at = Date.now()) {
  if (!record || record.status === 'done' || record.status === 'paused') return false
  if (record.startedAt === null || record.startedAt === undefined) return false
  const segment = segmentTiming(record, at)
  const accumulated = record.accumulatedTiming
  record.accumulatedTiming = {
    wallMs: (Number.isFinite(accumulated?.wallMs) ? accumulated.wallMs : 0) + segment.wallMs,
    waitingMs: (Number.isFinite(accumulated?.waitingMs) ? accumulated.waitingMs : 0) + segment.waitingMs,
  }
  record.blockingWaits = null
  record.startedAt = null
  return true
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
