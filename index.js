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
const ESTIMATOR_MODEL_ROUTE = `${ROUTE_PREFIX}/estimator-model`
const MAX_SETTINGS_BODY_BYTES = 8192
const MODEL_CATALOG_TIMEOUT_MS = 5000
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

function isOwnerPeer(peer) {
  try {
    return peer?.principal?.kind === 'owner'
  } catch {
    return false
  }
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function sendJson(res, status, payload, headers = {}) {
  if (res.writableEnded) return
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...headers,
  })
  res.end(JSON.stringify(payload))
}

function httpError(status, code, message) {
  const error = new Error(message)
  error.status = status
  error.code = code
  return error
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error ?? 'unknown error')
}

function hasJsonContentType(req) {
  const raw = req.headers?.['content-type']
  const value = Array.isArray(raw) ? raw[0] : raw
  return typeof value === 'string'
    && value.split(';', 1)[0].trim().toLowerCase() === 'application/json'
}

async function readJsonBody(req) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buffer.length
    if (total > MAX_SETTINGS_BODY_BYTES) {
      throw httpError(413, 'BODY_TOO_LARGE', 'request body is too large')
    }
    chunks.push(buffer)
  }
  if (total === 0) {
    throw httpError(400, 'INVALID_SELECTION', 'request body is required')
  }
  let parsed
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw httpError(400, 'INVALID_BODY', 'request body must be valid JSON')
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw httpError(400, 'INVALID_SELECTION', 'request body must be a JSON object')
  }
  return parsed
}

function listProviderModels(llm, provider) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`model list timed out after ${MODEL_CATALOG_TIMEOUT_MS}ms`))
    }, MODEL_CATALOG_TIMEOUT_MS)
  })
  return Promise.race([
    Promise.resolve().then(() => llm.listModels(provider)),
    timeout,
  ]).finally(() => {
    clearTimeout(timer)
  })
}

/**
 * Read the model directory the GUI already shows: every registered provider
 * route, with the models its adapter advertises. A provider whose catalog is
 * temporarily unavailable stays listed with an error so other providers remain
 * selectable.
 */
async function readEstimatorCatalog(llm) {
  const listed = await llm.listProviders()
  const providers = Array.isArray(listed) ? listed : []
  const rows = await Promise.all(providers.map(async (provider) => {
    const id = typeof provider?.id === 'string' ? provider.id : ''
    if (id === '') return null
    const name = nonEmptyString(provider?.name) ?? id
    try {
      const models = await listProviderModels(llm, id)
      const seen = new Set()
      const entries = []
      for (const model of Array.isArray(models) ? models : []) {
        const modelId = typeof model?.id === 'string' ? model.id : ''
        if (modelId === '' || seen.has(modelId)) continue
        seen.add(modelId)
        entries.push({
          id: modelId,
          name: nonEmptyString(model?.name) ?? modelId,
        })
      }
      return { id, name, models: entries }
    } catch (error) {
      return {
        id,
        name,
        models: [],
        error: errorText(error).slice(0, 500),
      }
    }
  }))
  return rows.filter((row) => row !== null)
}

function estimatorSaveTarget(ctx) {
  const editor = typeof ctx.get === 'function' ? ctx.get('configEditor') : undefined
  const entry = ctx.fiber?.entry
  if (!editor || typeof editor.edit !== 'function' || entry === undefined) return null
  return { editor, entry }
}

function readEstimatorSelection(body) {
  if (body.provider === null && body.model === null) {
    return { followTask: true, provider: null, model: null }
  }
  const provider = nonEmptyString(body.provider)
  const model = nonEmptyString(body.model)
  if (provider === undefined || model === undefined) {
    throw httpError(400, 'INVALID_SELECTION', 'provider and model must be non-empty strings, or both null')
  }
  return { followTask: false, provider, model }
}

async function validateEstimatorSelection(ctx, provider, model) {
  const registered = await ctx.llm.listProviders()
  const known = Array.isArray(registered) ? registered.some((entry) => entry?.id === provider) : false
  if (!known) {
    throw httpError(400, 'UNKNOWN_PROVIDER', `provider "${provider}" is not available`)
  }
  let models
  try {
    models = await listProviderModels(ctx.llm, provider)
  } catch (error) {
    throw httpError(503, 'CATALOG_UNAVAILABLE', `could not read models for provider "${provider}": ${errorText(error).slice(0, 300)}`)
  }
  if (!Array.isArray(models) || !models.some((entry) => entry?.id === model)) {
    throw httpError(400, 'UNKNOWN_MODEL', `model "${model}" is not available for provider "${provider}"`)
  }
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
    estimateProvider: record.estimateProvider ?? null,
    estimateModel: record.estimateModel ?? null,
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

/**
 * WebServer requires an authenticated Peer for these routes and Connection
 * enforces Host/Origin plus DSH's remote-access configuration before the
 * handler runs. The handler only adds the plugin's owner-only authorization.
 */
function createSessionReadRoute(ctx, routePath, payload) {
  return {
    kind: 'exact',
    path: routePath,
    auth: 'required',
    handler: async (req, res, peer) => {
      if (!isOwnerPeer(peer)) {
        sendJson(res, 403, { ok: false, error: 'forbidden', message: 'owner access is required' })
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

function createEstimatorModelRoute(ctx, configured) {
  return {
    kind: 'exact',
    path: ESTIMATOR_MODEL_ROUTE,
    auth: 'required',
    handler: async (req, res, peer) => {
      if (!isOwnerPeer(peer)) {
        sendJson(res, 403, { ok: false, error: 'forbidden', message: 'owner access is required' })
        return
      }
      const method = req.method ?? 'GET'
      if (method !== 'GET' && method !== 'POST') {
        sendJson(
          res,
          405,
          { ok: false, error: 'method-not-allowed', message: 'use GET or POST' },
          { allow: 'GET, POST' },
        )
        return
      }
      try {
        if (method === 'GET') {
          sendJson(res, 200, {
            ok: true,
            canSave: estimatorSaveTarget(ctx) !== null,
            configured,
            providers: await readEstimatorCatalog(ctx.llm),
          })
          return
        }
        if (!hasJsonContentType(req)) {
          throw httpError(415, 'UNSUPPORTED_MEDIA_TYPE', 'content-type must be application/json')
        }
        const target = estimatorSaveTarget(ctx)
        if (target === null) {
          throw httpError(409, 'SAVE_UNAVAILABLE', 'configuration cannot be saved in this profile')
        }
        const selection = readEstimatorSelection(await readJsonBody(req))
        if (!selection.followTask) {
          await validateEstimatorSelection(ctx, selection.provider, selection.model)
        }
        await target.editor.edit(target.entry, (current) => {
          const next = { ...current }
          if (selection.followTask) {
            delete next.estimateProvider
            delete next.estimateModel
          } else {
            next.estimateProvider = selection.provider
            next.estimateModel = selection.model
          }
          return next
        })
        sendJson(res, 200, {
          ok: true,
          configured: selection.followTask
            ? { provider: null, model: null }
            : { provider: selection.provider, model: selection.model },
        })
      } catch (error) {
        const status = Number.isInteger(error?.status) ? error.status : 500
        const code = typeof error?.code === 'string' ? error.code : 'INTERNAL'
        if (status >= 500) {
          ctx.logger?.warn?.(`time-expectation estimator route failed: ${error?.stack ?? error}`)
        }
        sendJson(res, status, { ok: false, error: code, message: errorText(error) })
      }
    },
  }
}

function createRoutes(
  ctx,
  claims,
  history,
  usageStore,
  modelManager,
  turnTimings,
  turnSpeed,
  estimatorConfig,
) {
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
    createEstimatorModelRoute(ctx, estimatorConfig),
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
  const configuredEstimateProvider = nonEmptyString(config.estimateProvider)
  const configuredEstimateModel = nonEmptyString(config.estimateModel)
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
      const taskProvider = typeof payload.modelSelection?.provider === 'string' ? payload.modelSelection.provider : ''
      const taskModel = typeof payload.modelSelection?.model === 'string' ? payload.modelSelection.model : ''
      const provider = configuredEstimateProvider ?? taskProvider
      const model = configuredEstimateModel ?? taskModel
      record.estimateProvider = provider === '' ? null : provider
      record.estimateModel = model === '' ? null : model
      const estimatorModelSelection = provider !== '' && model !== ''
        ? { provider, model }
        : undefined
      const startedAt = Date.now()
      try {
        const estimate = await estimateTask({
          llm: ctx.llm,
          modelSelection: estimatorModelSelection,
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
    const estimatorConfig = {
      provider: configuredEstimateProvider ?? null,
      model: configuredEstimateModel ?? null,
    }
    const disposers = createRoutes(
      ctx,
      claims,
      history,
      usageStore,
      modelManager,
      turnTimings,
      turnSpeed,
      estimatorConfig,
    )
      .map((definition) => ctx.webServer.register(definition))
    return () => {
      for (const dispose of disposers.splice(0)) dispose()
    }
  }, 'time-expectation: routes')
}
