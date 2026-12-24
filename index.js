import { TIME_CONSTANTS, buildContextText, buildEstimate, validManualMinutes } from './lib/time.js'
import { createOverrideStore } from './lib/store.js'
import { humanPromptFromMessages, latestHumanPrompt } from './lib/transcript.js'

export const inject = ['systemPrompt', 'webServer']

const ROUTE_PREFIX = '/api/time-expectation'
const MAX_BODY_BYTES = 16 * 1024
const MAX_SESSION_ID_CHARS = 256

function isValidSessionId(value) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= MAX_SESSION_ID_CHARS
    && !/[\u0000-\u001f\u007f]/.test(value)
}

function currentSession(ctx, sessionId) {
  try {
    const agents = ctx.get('agents')
    const agent = agents && typeof agents.get === 'function' ? agents.get(sessionId) : undefined
    return agent?.session ?? null
  } catch {
    return null
  }
}

function statePayload(store, sessionId, session) {
  const latest = latestHumanPrompt(session)
  const pending = store.pendingFor(sessionId)
  let latestInfo = null

  if (latest !== null) {
    const applied = store.appliedFor(sessionId, latest.key)
    const estimate = buildEstimate(latest.text, applied)
    latestInfo = {
      seq: latest.seq,
      chars: estimate.chars,
      autoMinutes: estimate.autoMinutes,
      manualMinutes: estimate.manualMinutes,
      minutes: estimate.minutes,
      band: estimate.band,
      bandLabel: estimate.bandLabel,
    }
  }

  return {
    ok: true,
    limits: TIME_CONSTANTS,
    pending,
    latest: latestInfo,
  }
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

function routeError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

async function readJsonBody(req) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > MAX_BODY_BYTES) throw routeError('BODY_TOO_LARGE', `request body exceeds ${MAX_BODY_BYTES} bytes`)
    chunks.push(chunk)
  }
  if (total === 0) throw routeError('BAD_JSON', 'request body is required')
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw routeError('BAD_JSON', 'request body is not valid JSON')
  }
}

function createRoutes(ctx, store) {
  const route = (path, method, handler) => ({
    kind: 'exact',
    path: `${ROUTE_PREFIX}/${path}`,
    handler: async (req, res) => {
      if (!isLoopbackRequest(req)) {
        sendJson(res, 403, { ok: false, error: 'forbidden', message: 'only loopback same-origin requests are accepted' })
        return
      }
      if (req.method !== method) {
        sendJson(res, 405, { ok: false, error: 'method-not-allowed', message: `use ${method}` })
        return
      }
      try {
        await handler(req, res)
      } catch (error) {
        const code = typeof error?.code === 'string' ? error.code : 'INTERNAL'
        const status = code === 'BODY_TOO_LARGE'
          ? 413
          : code === 'BAD_JSON' || code === 'INVALID_SESSION' || code === 'INVALID_MINUTES'
            ? 400
            : 500
        ctx.logger?.warn?.(`time-expectation route failed: ${error?.stack ?? error}`)
        sendJson(res, status, { ok: false, error: code, message: String(error?.message ?? error) })
      }
    },
  })

  const sessionIdFromQuery = (req) => {
    const sessionId = new URL(req.url ?? '/', 'http://localhost').searchParams.get('sessionId') ?? ''
    if (!isValidSessionId(sessionId)) throw routeError('INVALID_SESSION', 'invalid sessionId')
    return sessionId
  }

  return [
    route('state', 'GET', async (req, res) => {
      const sessionId = sessionIdFromQuery(req)
      sendJson(res, 200, statePayload(store, sessionId, currentSession(ctx, sessionId)))
    }),

    route('override', 'POST', async (req, res) => {
      const body = await readJsonBody(req)
      if (body === null || typeof body !== 'object' || Array.isArray(body)) {
        throw routeError('BAD_JSON', 'request body must be a JSON object')
      }
      const sessionId = body.sessionId
      if (!isValidSessionId(sessionId)) throw routeError('INVALID_SESSION', 'invalid sessionId')
      if (!Object.prototype.hasOwnProperty.call(body, 'minutes')) {
        throw routeError('INVALID_MINUTES', 'minutes is required (integer 1–60, or null)')
      }
      const minutes = body.minutes === null ? null : validManualMinutes(body.minutes)
      if (body.minutes !== null && minutes === null) {
        throw routeError('INVALID_MINUTES', 'minutes must be an integer from 1 to 60, or null')
      }

      const session = currentSession(ctx, sessionId)
      if (minutes === null) {
        store.clearPending(sessionId)
      } else {
        const latest = latestHumanPrompt(session)
        store.setPending(sessionId, minutes, latest?.key ?? null)
      }
      sendJson(res, 200, statePayload(store, sessionId, session))
    }),
  ]
}

export function apply(ctx) {
  const store = createOverrideStore()
  const claims = new Map()
  const contextTextFor = (session) => {
    if (!session || typeof session.id !== 'string') return ''
    const claimed = claims.get(session.id)
    if (claimed !== undefined) {
      const manual = claimed.key === null ? null : store.appliedFor(session.id, claimed.key)
      return buildContextText(buildEstimate(claimed.text, manual))
    }
    // Mid-turn plugin load/remount: the prompt is already committed, so it is
    // safe to use the latest direct human message as the fallback.
    const latest = latestHumanPrompt(session)
    if (latest === null) return ''
    return buildContextText(buildEstimate(latest.text, store.appliedFor(session.id, latest.key)))
  }

  // Claimed messages have not reached the Session log when the first prompt
  // assembly runs. Capture the authoritative decision here; step() refreshes
  // runtime-context providers again after this waterfall and commits that
  // refreshed snapshot before the first model request.
  ctx.effect(
    () => ctx.on('agent/pre-step', async (payload, next) => {
      const decision = await next()
      if (decision.kind !== 'enter' || payload.signal?.aborted) return decision
      const human = humanPromptFromMessages(decision.messages)
      if (human !== null) {
        const sessionId = payload.agent?.id ?? payload.agent?.session?.id
        if (typeof sessionId === 'string') {
          if (human.key !== null) store.resolveFor(sessionId, human.key)
          claims.set(sessionId, human)
        }
      }
      return decision
    }),
    'time-expectation: pre-step prompt capture',
  )

  ctx.effect(
    () => ctx.systemPrompt.context({
      name: 'time-expectation:turn',
      order: 125,
      required: true,
      interpolate: false,
      text: (context) => {
        const session = context?.session ?? context?.agent?.session
        return contextTextFor(session)
      },
    }),
    'time-expectation: runtime context',
  )

  ctx.effect(() => {
    const disposers = createRoutes(ctx, store).map((definition) => ctx.webServer.register(definition))
    return () => {
      for (const dispose of disposers.splice(0)) dispose()
    }
  }, 'time-expectation: routes')
}
