import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import test from 'node:test'

import { apply, inject } from '../index.js'

function humanEvent(seq, text) {
  return {
    seq,
    type: 'user/message',
    data: {
      id: `m-${seq}`,
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text }],
    },
  }
}

function mountHostTest(sessionId = 'session-test') {
  const session = { id: sessionId, snapshotEvents: () => events }
  let events = []
  let contextDefinition
  let preStepListener
  const routes = new Map()
  const ctx = {
    effect(setup) {
      return setup()
    },
    on(name, listener) {
      if (name === 'agent/pre-step') preStepListener = listener
      return () => {}
    },
    systemPrompt: {
      context(definition) {
        contextDefinition = definition
        return () => {}
      },
    },
    webServer: {
      register(definition) {
        routes.set(definition.path, definition)
        return () => {}
      },
    },
    get(name) {
      if (name === 'agents') return new Map([[sessionId, { session }]])
      return undefined
    },
    logger: { warn() {} },
  }

  apply(ctx)
  return {
    routes,
    contextText: () => contextDefinition.text({ session }),
    preStep: async (messages) => {
      const payload = { agent: { id: sessionId, session }, messages, signal: new AbortController().signal }
      return preStepListener(payload, async () => ({ kind: 'enter', messages }))
    },
    setEvents: (next) => { events = next },
    pushEvent: (event) => { events = [...events, event] },
  }
}

async function callRoute(route, { method = 'GET', url, body, remoteAddress = '127.0.0.1', host = '127.0.0.1:58633', origin } = {}) {
  const headers = { host }
  if (origin !== undefined) headers.origin = origin
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
  req.method = method
  req.url = url
  req.headers = headers
  req.socket = { remoteAddress }

  let ended = false
  let status
  let raw = ''
  const res = {
    get writableEnded() { return ended },
    writeHead(nextStatus) { status = nextStatus },
    end(chunk) { raw = String(chunk ?? ''); ended = true },
  }
  await route.handler(req, res)
  return { status, body: JSON.parse(raw) }
}

test('registers the dynamic context and both routes', () => {
  assert.deepEqual(inject, ['systemPrompt', 'webServer'])
  const host = mountHostTest()
  assert.deepEqual([...host.routes.keys()].sort(), [
    '/api/time-expectation/override',
    '/api/time-expectation/state',
  ])
  assert.equal(host.contextText(), '')
})

test('state returns the latest automatic estimate and rejects bad requests', async () => {
  const host = mountHostTest()
  host.setEvents([humanEvent(10, 'x'.repeat(401))])
  const state = host.routes.get('/api/time-expectation/state')

  let response = await callRoute(state, { url: '/api/time-expectation/state?sessionId=session-test' })
  assert.equal(response.status, 200)
  assert.equal(response.body.latest.seq, 10)
  assert.equal(response.body.latest.chars, 401)
  assert.equal(response.body.latest.autoMinutes, 3)
  assert.equal(response.body.pending, null)
  assert.equal(host.contextText().includes('自动估算'), true)

  response = await callRoute(state, { url: '/api/time-expectation/state?sessionId=session-test', remoteAddress: '192.168.1.4' })
  assert.equal(response.status, 403)

  response = await callRoute(state, {
    url: '/api/time-expectation/state?sessionId=session-test',
    origin: 'https://evil.example',
  })
  assert.equal(response.status, 403)

  response = await callRoute(state, { url: '/api/time-expectation/state?sessionId=session-test', method: 'POST' })
  assert.equal(response.status, 405)

  response = await callRoute(state, { url: '/api/time-expectation/state?sessionId=' })
  assert.equal(response.status, 400)
})

test('manual override is applied to exactly one new human turn', async () => {
  const host = mountHostTest()
  host.setEvents([humanEvent(10, 'x'.repeat(401))])
  const override = host.routes.get('/api/time-expectation/override')

  let response = await callRoute(override, {
    method: 'POST',
    url: '/api/time-expectation/override',
    body: { sessionId: 'session-test', minutes: 9 },
  })
  assert.equal(response.status, 200)
  assert.deepEqual(response.body.pending, { minutes: 9, afterId: 'm-10' })

  // Still the existing turn: the pending value applies to the next human message.
  assert.equal(host.contextText().includes('自动估算'), true)
  assert.equal(host.contextText().includes('约 3 分钟'), true)

  // The next prompt is still claimed, not committed to the Session log when
  // the first assembly runs. The pre-step capture must feed the provider.
  const nextEvent = humanEvent(19, 'y'.repeat(801))
  await host.preStep([nextEvent.data])
  host.pushEvent(nextEvent)
  const manualText = host.contextText()
  assert.match(manualText, /用户手动调整/)
  assert.match(manualText, /约 9 分钟/)
  assert.match(manualText, /自动估算为 5 分钟/)
  assert.match(manualText, /约 801 个字符/)
  // Repeated assembly within the same turn returns the same binding.
  assert.equal(host.contextText(), manualText)

  const followingEvent = humanEvent(20, '短问题')
  await host.preStep([followingEvent.data])
  host.pushEvent(followingEvent)
  const nextText = host.contextText()
  assert.match(nextText, /自动估算/)
  assert.match(nextText, /约 1 分钟/)
  assert.doesNotMatch(nextText, /用户手动调整/)
})

test('the first claimed prompt gets its estimate before it enters the Session log', async () => {
  const host = mountHostTest()
  const override = host.routes.get('/api/time-expectation/override')
  await callRoute(override, {
    method: 'POST',
    url: '/api/time-expectation/override',
    body: { sessionId: 'session-test', minutes: 4 },
  })

  // A fresh session has no committed user/message yet.
  assert.equal(host.contextText(), '')
  const first = humanEvent(1, 'x'.repeat(201))
  await host.preStep([first.data])
  const text = host.contextText()
  assert.match(text, /用户手动调整/)
  assert.match(text, /约 4 分钟/)
  assert.match(text, /自动估算为 2 分钟/)
  assert.match(text, /约 201 个字符/)
})

test('override rejects invalid values and null clears pending state', async () => {
  const host = mountHostTest()
  host.setEvents([humanEvent(10, 'x'.repeat(401))])
  const override = host.routes.get('/api/time-expectation/override')

  for (const minutes of [0, 61, 2.5, '5', 'bad']) {
    const bad = await callRoute(override, {
      method: 'POST',
      url: '/api/time-expectation/override',
      body: { sessionId: 'session-test', minutes },
    })
    assert.equal(bad.status, 400)
    assert.equal(bad.body.error, 'INVALID_MINUTES')
  }

  let response = await callRoute(override, {
    method: 'POST',
    url: '/api/time-expectation/override',
    body: { sessionId: 'session-test', minutes: 12 },
  })
  assert.equal(response.status, 200)
  assert.equal(response.body.pending.minutes, 12)

  response = await callRoute(override, {
    method: 'POST',
    url: '/api/time-expectation/override',
    body: { sessionId: 'session-test', minutes: null },
  })
  assert.equal(response.status, 200)
  assert.equal(response.body.pending, null)
  assert.match(host.contextText(), /自动估算/)
})
