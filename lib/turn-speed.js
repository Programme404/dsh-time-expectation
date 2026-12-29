/**
 * Current-turn model decode speed.
 *
 * DSH's built-in activity pill averages decodeTokens / decodeMs over the
 * whole Session. This tracker applies the same per-step measurement only to
 * the current/last Turn, so history (including a single retry or suspend gap)
 * cannot lower what the user sees for the current reply.
 */

function firstRunMemberTime(run, predicate) {
  const fragments = run.type === 'tool-call-chunks' ? run.args : run.texts
  if (!Array.isArray(fragments)) return undefined
  let time = run.time0
  if (!Number.isFinite(time)) return undefined
  for (let index = 0; index < fragments.length; index += 1) {
    if (index > 0) time += Number.isFinite(run.dt?.[index - 1]) ? run.dt[index - 1] : 0
    if (predicate(fragments[index])) return time
  }
  return undefined
}

/**
 * First output-token timestamp carried by one compact durable assistant stream.
 * Mirrors DSH's decode-speed boundary so the displayed turn speed is comparable
 * with the built-in measurement.
 * @param stream - durable AssistantStreamRecord list.
 * @returns epoch milliseconds, or undefined when the stream has no token.
 */
export function firstTokenTime(stream) {
  if (!Array.isArray(stream)) return undefined
  for (const record of stream) {
    if (record === null || typeof record !== 'object') continue
    if (record.type === 'chunk') {
      const chunk = record.chunk
      if (chunk === null || typeof chunk !== 'object') continue
      if ((chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') && chunk.text !== '') {
        return record.time
      }
      if (chunk.type === 'tool-call-delta'
        && (chunk.argumentsDelta !== '' || chunk.name !== undefined)) {
        return record.time
      }
      continue
    }
    if (record.type === 'tool-call-chunks' && record.name !== undefined) {
      return record.time0
    }
    if (record.type === 'text-chunks'
      || record.type === 'reasoning-chunks'
      || record.type === 'tool-call-chunks') {
      const time = firstRunMemberTime(record, (fragment) => fragment !== '')
      if (time !== undefined) return time
    }
  }
  return undefined
}

function blankSession() {
  return {
    turn: null,
    outputTokens: 0,
    decodeMs: 0,
    openStep: null,
  }
}

function resetTurn(state, turn) {
  if (state.turn === turn) return
  state.turn = turn
  state.outputTokens = 0
  state.decodeMs = 0
  state.openStep = null
}

function outputTokensOf(data) {
  const value = data?.usage?.outputTokens
  return Number.isFinite(value) && value >= 0 ? value : null
}

/**
 * Fold per-session events into the current/last Turn's decode totals.
 */
export function createTurnSpeedTracker() {
  const sessions = new Map()

  function stateFor(sessionId) {
    let state = sessions.get(sessionId)
    if (state === undefined) {
      state = blankSession()
      sessions.set(sessionId, state)
    }
    return state
  }

  return {
    onSessionEvent(session, event) {
      const sessionId = session?.id
      if (typeof sessionId !== 'string' || sessionId === '' || event === null || typeof event !== 'object') {
        return
      }
      const data = event.data
      const turn = data?.turn
      if (!Number.isInteger(turn)) return
      const state = stateFor(sessionId)

      switch (event.type) {
        case 'turn/start': {
          resetTurn(state, turn)
          state.openStep = null
          return
        }
        case 'step/start': {
          resetTurn(state, turn)
          state.openStep = {
            turn,
            step: data?.step,
            firstTokenTime: null,
          }
          return
        }
        case 'assistant/attempt': {
          resetTurn(state, turn)
          const open = state.openStep
          if (open !== null && (open.turn !== turn || open.step !== data?.step)) return
          const first = open?.firstTokenTime ?? firstTokenTime(data?.stream)
          if (first === undefined) return
          if (open === null) {
            state.openStep = { turn, step: data?.step, firstTokenTime: first }
          } else if (open.firstTokenTime === null) {
            open.firstTokenTime = first
          }
          return
        }
        case 'assistant/message': {
          resetTurn(state, turn)
          const open = state.openStep !== null
            && state.openStep.turn === turn
            && state.openStep.step === data?.step
            ? state.openStep
            : null
          const first = open?.firstTokenTime ?? firstTokenTime(data?.stream)
          const outputTokens = outputTokensOf(data)
          if (first !== undefined && outputTokens !== null && Number.isFinite(event.time)) {
            state.decodeMs += Math.max(0, event.time - first)
            state.outputTokens += outputTokens
          }
          if (open !== null) state.openStep = null
          return
        }
        case 'step/end': {
          if (state.openStep !== null
            && (state.openStep.turn !== turn || state.openStep.step !== data?.step)) {
            return
          }
          state.openStep = null
          return
        }
        case 'turn/end': {
          state.openStep = null
          return
        }
        default:
          return
      }
    },
    /**
     * @returns current/last Turn speed, or null before a usable step exists.
     */
    forSession(sessionId) {
      if (typeof sessionId !== 'string') return null
      const state = sessions.get(sessionId)
      if (state === undefined || state.turn === null) return null
      if (!(state.decodeMs > 0) || !(state.outputTokens > 0)) return null
      const tps = state.outputTokens / (state.decodeMs / 1000)
      if (!Number.isFinite(tps)) return null
      return {
        turn: state.turn,
        outputTokens: state.outputTokens,
        decodeMs: state.decodeMs,
        tps: Math.round(tps * 100) / 100,
      }
    },
    forget(sessionId) {
      sessions.delete(sessionId)
    },
  }
}
