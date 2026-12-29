import path from 'node:path'

import { buildTaskContextText, countPromptChars, fallbackEstimateSeconds } from './lib/time.js'
import { estimateTask, ESTIMATE_TIMEOUT_MS } from './lib/estimator.js'
import { createHistoryStore, defaultDataDir, expandDshHome } from './lib/history.js'
import { FEATURE_VERSION, extractFeatures, shrunkResidualFor } from './lib/features.js'
import { createUsageStore, usageEntryFromResult, USAGE_FILE } from './lib/usage.js'
import { createModelManager } from './lib/model-manager.js'
import { humanPromptFromMessages, recentConversationContext } from './lib/transcript.js'
import { createTurnSpeedTracker } from './lib/turn-speed.js'
import { createTurnTimingStore } from './lib/turn-timings.js'
import {
  beginBlockingWait,
  checkpointTaskTiming,
  currentElapsedMs,
  endBlockingWait,
  finishTaskTiming,
  networkRetryWaitId,
} from './lib/timing.js'

export const inject = ['systemPrompt', 'webServer', 'llm']

const ROUTE_PREFIX = '/api/time-expectation'
const MAX_SESSION_ID_CHARS = 256
const MIN_CALIBRATION_SECONDS = 5
const MAX_CALIBRATION_SECONDS = 86400

function clamp(value, low, high) {
  return Math.min(high, Math.max(low, value))
}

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
    baseSeconds: record.baseSeconds ?? null,
    estimatedSeconds: record.estimatedSeconds ?? null,
    complexity: record.complexity ?? null,
    reason: record.reason ?? '',
    fallback: record.fallback === true,
    calibration: record.calibration ?? null,
    actualMs: record.actualMs ?? null,
    elapsedMs: currentElapsedMs(record),
    wallMs: record.wallMs ?? null,
    waitingMs: record.waitingMs ?? null,
    outcome: record.outcome ?? null,
    historyRecorded: record.historyRecorded === true,
    estimatorError: record.estimatorError ?? null,
  }
}

function statePayload(claims, history, usageStore, modelManager, turnSpeed, sessionId) {
  return {
    ok: true,
    current: publicRecord(claims.get(sessionId)),
    turnSpeed: turnSpeed.forSession(sessionId),
    history: history.summary(),
    model: modelManager.info(),
    usage: usageStore.summary(),
  }
}

function resumeSourceOf(messages) {
  if (!Array.isArray(messages)) return false
  let reportRequested = false
  let continuation = false
  for (const message of messages) {
    if (message?.role !== 'user') continue
    const source = message.source
    if (source?.kind === 'pause-report') {
      if (source.summary === 'Pause report request') reportRequested = true
      else if (source.summary === 'Continue paused task') continuation = true
    } else if (source?.kind === 'goal') {
      continuation = true
    }
  }
  return continuation && !reportRequested
}

function createSessionReadRoute(ctx, routePath, payload) {
  return {
    kind: 'exact',
    path: routePath,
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
        sendJson(res, 200, payload(sessionId))
      } catch (error) {
        ctx.logger?.warn?.(`time-expectation read route failed: ${error?.stack ?? error}`)
        sendJson(res, 500, { ok: false, error: 'INTERNAL', message: String(error?.message ?? error) })
      }
    },
  }
}

function createRoutes(ctx, claims, history, usageStore, modelManager, turnTimings, turnSpeed) {
  return [
    createSessionReadRoute(
      ctx,
      `${ROUTE_PREFIX}/state`,
      (sessionId) => statePayload(claims, history, usageStore, modelManager, turnSpeed, sessionId),
    ),
    createSessionReadRoute(
      ctx,
      `${ROUTE_PREFIX}/turn-timings`,
      (sessionId) => ({ ok: true, turnTimings: turnTimings.forSession(sessionId) }),
    ),
  ]
}

const CLAIMS_REGISTRY = Symbol.for('dsh-time-expectation.claims.v1')

/**
 * Task records live in the host process, keyed by the resolved data directory.
 * Reusing them across apply() calls preserves the timing of a running turn when
 * this plugin is reloaded in place (for example while updating the plugin),
 * without leaking records into another profile's data directory. A full DSH
 * restart still starts with a fresh process and therefore a fresh registry.
 */
function claimsForDataDir(dataDir) {
  let registry = globalThis[CLAIMS_REGISTRY]
  if (!(registry instanceof Map)) {
    registry = new Map()
    globalThis[CLAIMS_REGISTRY] = registry
  }
  const key = path.resolve(dataDir)
  let claims = registry.get(key)
  if (!(claims instanceof Map)) {
    claims = new Map()
    registry.set(key, claims)
  }
  return claims
}

export function apply(ctx, config = {}) {
  const configuredDataDir = expandDshHome(config.dataDir)
  const configuredHistoryFile = expandDshHome(config.historyFile)
  const dataDir = typeof configuredDataDir === 'string' && configuredDataDir !== ''
    ? configuredDataDir
    : (typeof configuredHistoryFile === 'string' && configuredHistoryFile !== ''
        ? path.dirname(configuredHistoryFile)
        : defaultDataDir())
  const estimateTimeoutMs = Number.isFinite(config.estimateTimeoutMs) && config.estimateTimeoutMs > 0
    ? config.estimateTimeoutMs
    : ESTIMATE_TIMEOUT_MS
  const history = createHistoryStore(dataDir)
  const usageStore = createUsageStore(path.join(dataDir, USAGE_FILE))
  const turnTimings = createTurnTimingStore(dataDir)
  const turnSpeed = createTurnSpeedTracker()
  const modelManager = createModelManager({
    dataDir,
    logger: ctx.logger,
    autoTrain: config.autoTrain !== false,
    trainDelayMs: config.trainDelayMs,
    minNewSamples: config.minNewSamples,
    trainerOptions: config.trainerOptions,
  })
  const claims = claimsForDataDir(dataDir)

  function pauseReportService() {
    if (typeof ctx.get !== 'function') return undefined
    try {
      return ctx.get('pauseReport')
    } catch {
      return undefined
    }
  }

  function pauseIsActive(sessionId) {
    const pauseReport = pauseReportService()
    if (!pauseReport || typeof pauseReport.isPausing !== 'function') return false
    try {
      return pauseReport.isPausing(sessionId) === true
    } catch {
      return false
    }
  }

  function continuedInstruction(text) {
    const pauseReport = pauseReportService()
    if (!pauseReport || typeof pauseReport.parseContinuation !== 'function') return null
    try {
      const instruction = pauseReport.parseContinuation(text)
      return typeof instruction === 'string' && instruction !== '' ? instruction : null
    } catch {
      return null
    }
  }

  ctx.effect(() => () => modelManager.dispose(), 'time-expectation: model manager')

  // A startup with enough samples may catch up an overdue calibration model.
  try {
    modelManager.maybeTrain(history.trainingRecords())
  } catch (error) {
    ctx.logger?.warn?.(`time-expectation: initial training check failed: ${error?.message ?? error}`)
  }

  ctx.effect(
    () => ctx.systemPrompt.context({
      name: 'time-expectation:turn',
      order: 125,
      required: true,
      interpolate: false,
      text: (context) => {
        const session = context?.session ?? context?.agent?.session
        if (!session) return ''
        const record = claims.get(session.id)
        // A paused task and its progress-report turn keep the saved estimate,
        // but the report must not be framed as a new execution of the task.
        if (record?.status === 'paused') return ''
        return buildTaskContextText(record)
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
      const sessionId = payload.agent?.id ?? payload.agent?.session?.id
      if (typeof sessionId !== 'string') return decision
      const existing = claims.get(sessionId)
      const human = humanPromptFromMessages(decision.messages)

      if (human === null) {
        // Continuing without a new instruction (a resumed Goal or the pause
        // plugin's continue notice) keeps the saved estimate and restarts the
        // timer; the progress-report turn deliberately does not.
        if (existing?.status === 'paused' && resumeSourceOf(decision.messages)) {
          existing.status = 'estimated'
          existing.startedAt = Date.now()
          existing.turn = payload.turn
          existing.outcome = null
          existing.blockingWaits = null
        }
        return decision
      }

      const rawInstruction = existing?.status === 'paused' ? continuedInstruction(human.text) : null
      const continuingPaused = rawInstruction !== null
      if (!continuingPaused && existing !== undefined
        && (existing.latestPromptKey ?? existing.key) === human.key) return decision

      let record
      let promptText
      if (continuingPaused) {
        record = existing
        const previousText = typeof record.promptText === 'string' && record.promptText !== ''
          ? record.promptText
          : ''
        promptText = previousText === '' ? rawInstruction : `${previousText}\n\n${rawInstruction}`
        record.promptText = promptText
        record.latestPromptKey = human.key
        record.chars = countPromptChars(promptText)
        record.turn = payload.turn
        record.status = 'estimating'
        record.baseSeconds = null
        record.estimatedSeconds = null
        record.complexity = null
        record.reason = ''
        record.fallback = false
        record.calibration = { source: 'pending' }
        record.features = null
        record.estimatorError = null
        record.startedAt = null
        record.actualMs = null
        record.wallMs = null
        record.waitingMs = null
        record.outcome = null
        record.historyRecorded = false
        record.blockingWaits = null
      } else {
        promptText = human.text
        record = {
          key: human.key,
          latestPromptKey: human.key,
          promptText,
          turn: payload.turn,
          chars: countPromptChars(promptText),
          status: 'estimating',
          baseSeconds: null,
          estimatedSeconds: null,
          complexity: null,
          reason: '',
          fallback: false,
          calibration: { source: 'pending' },
          features: null,
          blockingWaits: null,
          featureVersion: FEATURE_VERSION,
          estimatorError: null,
          createdAt: Date.now(),
          startedAt: null,
          actualMs: null,
          wallMs: null,
          waitingMs: null,
          outcome: null,
          historyRecorded: false,
        }
        claims.set(sessionId, record)
      }

      let recentContext = ''
      try {
        recentContext = recentConversationContext(payload.agent?.session, human.key, 3, 300)
      } catch {
        recentContext = ''
      }
      const provider = payload.modelSelection?.provider ?? ''
      const model = payload.modelSelection?.model ?? ''
      const startedAt = Date.now()
      try {
        const estimate = await estimateTask({
          llm: ctx.llm,
          modelSelection: payload.modelSelection,
          sessionId,
          promptText,
          recentContext,
          signal: payload.signal,
          timeoutMs: estimateTimeoutMs,
        })
        usageStore.record(usageEntryFromResult({
          at: Date.now(),
          ok: true,
          provider,
          model,
          latencyMs: Date.now() - startedAt,
          usage: estimate.usage,
        }))
        if (payload.signal?.aborted) {
          record.estimatorError = 'cancelled'
          return decision
        }

        record.baseSeconds = estimate.estimatedSeconds
        record.complexity = estimate.complexity
        record.reason = estimate.reason

        const priorSamples = history.records()
        const features = extractFeatures({
          promptText,
          recentContext,
          baseSeconds: estimate.estimatedSeconds,
          complexity: estimate.complexity,
          historySamples: priorSamples,
        })
        record.features = features

        const neural = modelManager.calibrate(estimate.estimatedSeconds, features)
        if (neural !== null) {
          record.estimatedSeconds = neural.estimatedSeconds
          record.calibration = {
            source: 'mlp',
            modelVersion: neural.modelVersion,
            modelSampleCount: neural.modelSampleCount,
            blendAlpha: Number(neural.blendAlpha.toFixed(3)),
          }
        } else {
          const residual = priorSamples.length >= 2
            ? shrunkResidualFor(priorSamples, estimate.complexity)
            : 0
          const calibrated = clamp(Math.round(estimate.estimatedSeconds * Math.exp(residual)), MIN_CALIBRATION_SECONDS, MAX_CALIBRATION_SECONDS)
          record.estimatedSeconds = calibrated
          record.calibration = Math.abs(residual) > 1e-6
            ? { source: 'median-history', historySamples: priorSamples.length }
            : { source: 'llm-base' }
        }
        record.startedAt = Date.now()
        record.status = 'estimated'
      } catch (error) {
        usageStore.record(usageEntryFromResult({
          at: Date.now(),
          ok: false,
          provider,
          model,
          latencyMs: Date.now() - startedAt,
          usage: error?.usage,
          errorCode: error?.code ?? error?.name ?? 'ESTIMATOR_ERROR',
        }))
        record.estimatorError = String(error?.message ?? error)
        if (payload.signal?.aborted) return decision
        record.estimatedSeconds = fallbackEstimateSeconds(record.chars)
        record.fallback = true
        record.calibration = { source: 'fallback' }
        record.startedAt = Date.now()
        record.status = 'estimated'
        ctx.logger?.warn?.(`time-expectation: estimator failed, using rough fallback: ${record.estimatorError}`)
      }
      return decision
    }),
    'time-expectation: estimate before first step',
  )

  ctx.effect(
    () => ctx.on('session/event', (session, event) => {
      const sessionId = session?.id
      if (typeof sessionId !== 'string') return
      if (event?.type !== 'turn/end') return
      const turn = event.data?.turn
      const record = claims.get(sessionId)
      if (!record || record.status === 'done' || record.status === 'paused' || record.turn !== turn) return
      const endedAt = Date.now()
      const reason = event.data?.reason
      if (reason?.kind === 'aborted'
        && reason.reason?.kind === 'user'
        && pauseIsActive(sessionId)
        && checkpointTaskTiming(record, endedAt)) {
        // The pause plugin took this turn after a step boundary. Keep the record
        // for a later continue instead of treating the cancellation as a failed
        // task; the report turn and the paused interval never enter its time.
        record.status = 'paused'
        record.outcome = null
        record.completedAt = null
        return
      }
      const timing = finishTaskTiming(record, endedAt)
      record.wallMs = timing.wallMs
      record.waitingMs = timing.waitingMs
      record.actualMs = timing.actualMs
      record.blockingWaits = null
      record.completedAt = endedAt
      record.outcome = event.data?.reason?.kind ?? 'unknown'
      record.status = 'done'

      if (timing.waitingMs > 0) {
        try {
          turnTimings.record({
            sessionId,
            turn,
            at: endedAt,
            wallMs: timing.wallMs,
            waitingMs: timing.waitingMs,
            outcome: record.outcome,
          })
        } catch (error) {
          ctx.logger?.warn?.(`time-expectation: completion annotation store failed: ${error?.message ?? error}`)
        }
      }

      if (record.outcome === 'completed'
        && record.fallback !== true
        && Number.isFinite(record.baseSeconds)
        && record.baseSeconds > 0
        && Number.isFinite(record.estimatedSeconds)
        && record.estimatedSeconds > 0
        && record.complexity !== null
        && Array.isArray(record.features)) {
        const actualSeconds = Math.max(1, Math.round(record.actualMs / 1000))
        const recorded = history.record({
          messageId: record.key,
          at: endedAt,
          baseSeconds: record.baseSeconds,
          actualMs: record.actualMs,
          wallMs: record.wallMs,
          waitingMs: record.waitingMs,
          actualSeconds,
          complexity: record.complexity,
          chars: record.chars,
          outcome: 'completed',
          features: record.features,
          featureVersion: record.featureVersion,
          calibrationSource: record.calibration?.source,
        })
        record.historyRecorded = recorded === true
        if (recorded) {
          try {
            modelManager.maybeTrain(history.trainingRecords())
          } catch (error) {
            ctx.logger?.warn?.(`time-expectation: training schedule failed: ${error?.message ?? error}`)
          }
        }
      }
    }),
    'time-expectation: record completed task duration',
  )

  ctx.effect(
    () => ctx.on('agent/paused', ({ agent, id }) => {
      const record = claims.get(agent?.id)
      if (record) beginBlockingWait(record, id)
    }),
    'time-expectation: exclude user-decision wait start',
  )

  ctx.effect(
    () => ctx.on('agent/resumed', ({ agent, id }) => {
      const record = claims.get(agent?.id)
      if (record) endBlockingWait(record, id)
    }),
    'time-expectation: exclude user-decision wait end',
  )

  ctx.effect(
    () => ctx.on('session/event', (session, event) => {
      if (event?.type !== 'llm/retry' && event?.type !== 'llm/retry-started') return
      const record = claims.get(session?.id)
      if (!record || record.status === 'done' || record.status === 'paused' || event.data?.turn !== record.turn) return
      const waitId = networkRetryWaitId(event.data)
      if (waitId === null) return
      const at = Number.isFinite(event.time) ? event.time : Date.now()
      if (event.type === 'llm/retry') {
        beginBlockingWait(record, waitId, at)
      } else {
        endBlockingWait(record, waitId, at)
      }
    }),
    'time-expectation: exclude network retry waits',
  )

  ctx.effect(
    () => ctx.on('session/event', (session, event) => turnSpeed.onSessionEvent(session, event)),
    'time-expectation: current turn output speed',
  )

  ctx.effect(
    () => ctx.on('session/disposed', (session) => {
      if (typeof session?.id === 'string') turnSpeed.forget(session.id)
    }),
    'time-expectation: forget disposed turn speed',
  )

  ctx.effect(() => {
    const disposers = createRoutes(ctx, claims, history, usageStore, modelManager, turnTimings, turnSpeed)
      .map((definition) => ctx.webServer.register(definition))
    return () => {
      for (const dispose of disposers.splice(0)) dispose()
    }
  }, 'time-expectation: routes')
}
