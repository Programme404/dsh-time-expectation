/**
 * Active-time accounting for one task. Wall time runs from the end of the
 * estimator call to turn/end; blocking waits for user decisions (question
 * answers, approvals) are excluded through DSH's agent/paused and agent/resumed
 * events. Multiple waits may overlap, so elapsed time is measured from the
 * first active wait until the last one settles.
 */

export function createWaitTracker() {
  return {
    activeIds: new Set(),
    startedAt: null,
    elapsedMs: 0,
  }
}

export function beginUserWait(record, waitId, now = Date.now()) {
  if (!record || record.status === 'done' || record.startedAt === null) return false
  if (typeof waitId !== 'string' || waitId === '') return false
  if (!record.userWaits) record.userWaits = createWaitTracker()
  const waits = record.userWaits
  if (waits.activeIds.has(waitId)) return false
  if (waits.activeIds.size === 0) waits.startedAt = now
  waits.activeIds.add(waitId)
  return true
}

export function endUserWait(record, waitId, now = Date.now()) {
  if (!record || record.status === 'done' || !record.userWaits) return false
  const waits = record.userWaits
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
  const waits = record.userWaits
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
