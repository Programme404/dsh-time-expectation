/** In-memory, one-shot manual overrides. `null` sequence means the session had no human prompt yet. */
export function createOverrideStore() {
  const pending = new Map()
  const applied = new Map()

  return {
    setPending(sessionId, minutes, afterSeq) {
      pending.set(sessionId, { minutes, afterSeq })
    },

    clearPending(sessionId) {
      pending.delete(sessionId)
    },

    pendingFor(sessionId) {
      const entry = pending.get(sessionId)
      return entry === undefined ? null : { ...entry }
    },

    appliedFor(sessionId, seq) {
      const entry = applied.get(sessionId)
      return entry !== undefined && entry.seq === seq ? entry.minutes : null
    },

    /**
     * Consume a pending override when a new human message (higher seq) arrives.
     * Keep the applied value for every step of that same turn.
     */
    resolveFor(sessionId, seq) {
      const entry = pending.get(sessionId)
      if (entry !== undefined && (entry.afterSeq === null || seq > entry.afterSeq)) {
        pending.delete(sessionId)
        applied.set(sessionId, { seq, minutes: entry.minutes })
      }
      const current = applied.get(sessionId)
      return current !== undefined && current.seq === seq ? current.minutes : null
    },
  }
}
