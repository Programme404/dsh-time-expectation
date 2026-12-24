import { buildTaskContextText, countPromptChars, fallbackEstimateSeconds } from './lib/time.js'
import { estimateTask, ESTIMATE_TIMEOUT_MS } from './lib/estimator.js'
import { createHistoryStore, defaultHistoryPath } from './lib/history.js'
import { humanPromptFromMessages, recentConversationContext } from './lib/transcript.js'

export const inject = ['systemPrompt', 'webServer', 'llm']

const ROUTE_PREFIX = '/api/time-expectation'
const MAX_SESSION_ID_CHARS = 256

function isValidSessionId(value) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= MAX_SESSION_ID_CHARS
    && !/[\u0000-\u001f\u007f]/.test(value)
}

function isLoopbackAddress(address) {
  if (typeof address !== 'string') return false
  let normalized = address.toLowerCase()
  if (normalized.startsWith('::ffff:')) normalized = normalized.slice(7)
  if (normalized === '::1') return true
  const match = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(normalized)
  return match !== null && match.slice(1).every((part) => Number(part) <= 255)
}

function isLoopbackHostname(hostname) {
  if (hostname === 'localhost') return true
  return isLoopbackAddress(hostname.replace(/^\[|\]$/g, ''))
}

/** Only answer loopback, same-origin requests; forwarding headers are never trusted. */
function isLoopbackRequest(req) {
  if (!isLoopbackAddress(req.socket?.remoteAddress)) return false
  const host = req.headers?.host
  if (typeof host !== 'string') return false
  let hostUrl
  try {
    hostUrl = new URL(`http://${host}`)
  } catch {
    return false
  }
  if (!isLoopbackHostname(hostUrl.hostname.toLowerCase())) return false
  if (req.headers['sec-fetch-site'] === 'cross-site') return false
  const origin = req.headers.origin
  if (origin === undefined) return true
  try {
    return new URL(origin).host === hostUrl.host
  } catch {
    return false
  }
}

function sendJson(res, status, payload) {
  if (res.writableEnded) return
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(JSON.stringify(payload))
}

function publicRecord(record) {
  if (!record) return null
  return {
    status: record.status,
    turn: record.turn ?? null,
    chars: record.chars,
    estimatedSeconds: record.estimatedSeconds ?? null,
    complexity: record.complexity ?? null,
    reason: record.reason ?? '',
    fallback: record.fallback === true,
    actualMs: record.actualMs ?? null,
    outcome: record.outcome ?? null,
    historyRecorded: record.historyRecorded === true,
  }
}

function statePayload(claims, history, sessionId) {
  return {
    ok: true,
    current: publicRecord(claims.get(sessionId)),
    history: history.summary(),
  }
}

function createRoutes(ctx, claims, history) {
  return [{
    kind: 'exact',
    path: `${ROUTE_PREFIX}/state`,
    handler: async (req, res) => {
      if (!isLoopbackRequest(req)) {
        sendJson(res, 403, { ok: false, error: 'forbidden', message: 'only loopback same-origin requests are accepted' })
        return
      }
      if (req.method !== 'GET') {
        sendJson(res, 405, { ok: false, error: 'method-not-allowed', message: 'use GET' })
        return
      }
      try {
        const sessionId = new URL(req.url ?? '/', 'http://localhost').searchParams.get('sessionId') ?? ''
        if (!isValidSessionId(sessionId)) {
          sendJson(res, 400, { ok: false, error: 'INVALID_SESSION', message: 'invalid sessionId' })
          return
        }
        sendJson(res, 200, statePayload(claims, history, sessionId))
      } catch (error) {
        ctx.logger?.warn?.(`time-expectation state route failed: ${error?.stack ?? error}`)
        sendJson(res, 500, { ok: false, error: 'INTERNAL', message: String(error?.message ?? error) })
      }
    },
  }]
}

export function apply(ctx, config = {}) {
  const historyFile = typeof config.historyFile === 'string' && config.historyFile !== ''
    ? config.historyFile
    : defaultHistoryPath()
  const estimateTimeoutMs = Number.isFinite(config.estimateTimeoutMs) && config.estimateTimeoutMs > 0
    ? config.estimateTimeoutMs
    : ESTIMATE_TIMEOUT_MS
  const history = createHistoryStore(historyFile)
  const claims = new Map()

  ctx.effect(
    () => ctx.systemPrompt.context({
      name: 'time-expectation:turn',
      order: 125,
      required: true,
      interpolate: false,
      text: (context) => {
        const session = context?.session ?? context?.agent?.session
        if (!session) return ''
        return buildTaskContextText(claims.get(session.id))
      },
    }),
    'time-expectation: task context',
  )

  ctx.effect(
    () => ctx.on('agent/pre-step', async (payload, next) => {
      const decision = await next()
      if (decision.kind !== 'enter' || payload.signal?.aborted) return decision
      if (payload.step !== 1) return decision
      if (payload.agent?.session?.header?.origin === 'subagent') return decision
      const human = humanPromptFromMessages(decision.messages)
      if (human === null) return decision
      const sessionId = payload.agent?.id ?? payload.agent?.session?.id
      if (typeof sessionId !== 'string') return decision

      const existing = claims.get(sessionId)
      if (existing !== undefined && existing.key === human.key) return decision

      const record = {
        key: human.key,
        turn: payload.turn,
        chars: countPromptChars(human.text),
        status: 'estimating',
        estimatedSeconds: null,
        complexity: null,
        reason: '',
        fallback: false,
        estimatorError: null,
        createdAt: Date.now(),
        startedAt: null,
        actualMs: null,
        outcome: null,
        historyRecorded: false,
      }
      claims.set(sessionId, record)

      let recentContext = ''
      try {
        recentContext = recentConversationContext(payload.agent?.session, human.key)
      } catch {
        recentContext = ''
      }
      const historySummary = history.summary()
      try {
        const estimate = await estimateTask({
          llm: ctx.llm,
          modelSelection: payload.modelSelection,
          sessionId,
          promptText: human.text,
          recentContext,
          historySummary,
          signal: payload.signal,
          timeoutMs: estimateTimeoutMs,
        })
        record.estimatedSeconds = estimate.estimatedSeconds
        record.complexity = estimate.complexity
        record.reason = estimate.reason
      } catch (error) {
        if (payload.signal?.aborted) {
          record.estimatorError = String(error?.message ?? error)
          return decision
        }
        record.estimatedSeconds = fallbackEstimateSeconds(record.chars)
        record.fallback = true
        record.estimatorError = String(error?.message ?? error)
        ctx.logger?.warn?.(`time-expectation: estimator failed, using rough fallback: ${record.estimatorError}`)
      }

      record.startedAt = Date.now()
      record.status = 'estimated'
      return decision
    }),
    'time-expectation: estimate before first step',
  )

  ctx.effect(
    () => ctx.on('session/event', (session, event) => {
      if (event?.type !== 'turn/end') return
      const record = claims.get(session?.id)
      if (!record || record.status === 'done' || record.turn !== event.data?.turn) return
      const endedAt = Date.now()
      const startedAt = record.startedAt ?? record.createdAt
      record.actualMs = Math.max(0, endedAt - startedAt)
      record.completedAt = endedAt
      record.outcome = event.data?.reason?.kind ?? 'unknown'
      record.status = 'done'

      if (record.outcome === 'completed'
        && record.fallback !== true
        && Number.isFinite(record.estimatedSeconds)
        && record.estimatedSeconds > 0
        && record.complexity !== null) {
        const result = history.record({
          at: endedAt,
          messageId: record.key,
          complexity: record.complexity,
          estimatedSeconds: record.estimatedSeconds,
          actualMs: record.actualMs,
          chars: record.chars,
          outcome: record.outcome,
        })
        record.historyRecorded = result?.recorded === true
        if (result?.persisted === false) {
          ctx.logger?.warn?.('time-expectation: could not persist history (kept in memory)')
        }
      }
    }),
    'time-expectation: record completed task duration',
  )

  ctx.effect(() => {
    const disposers = createRoutes(ctx, claims, history).map((definition) => ctx.webServer.register(definition))
    return () => {
      for (const dispose of disposers.splice(0)) dispose()
    }
  }, 'time-expectation: routes')
}
