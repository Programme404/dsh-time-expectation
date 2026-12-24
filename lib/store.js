/** In-memory, one-shot manual overrides. Keys are human message ids; `null` means no prior prompt. */
export function createOverrideStore() {
  const pending = new Map()
  const applied = new Map()

  return {
    setPending(sessionId, minutes, afterId) {
      pending.set(sessionId, { minutes, afterId })
    },

    clearPending(sessionId) {
      pending.delete(sessionId)
    },

    pendingFor(sessionId) {
      const entry = pending.get(sessionId)
      return entry === undefined ? null : { ...entry }
    },

    appliedFor(sessionId, messageId) {
      const entry = applied.get(sessionId)
      return entry !== undefined && entry.messageId === messageId ? entry.minutes : null
    },

    /**
     * Consume a pending override when a new human message (different id) arrives.
     * Keep the applied value for every step of that same turn.
     */
    resolveFor(sessionId, messageId) {
      const entry = pending.get(sessionId)
      if (entry !== undefined && (entry.afterId === null || messageId !== entry.afterId)) {
        pending.delete(sessionId)
        applied.set(sessionId, { messageId, minutes: entry.minutes })
      }
      const current = applied.get(sessionId)
      return current !== undefined && current.messageId === messageId ? current.minutes : null
    },
  }
}
