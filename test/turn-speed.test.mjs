import assert from 'node:assert/strict'
import test from 'node:test'

import {
  createTurnSpeedTracker,
  firstTokenTime,
} from '../lib/turn-speed.js'

function attempt(stream, turn = 1, step = 1) {
  return { type: 'assistant/attempt', time: 0, data: { turn, step, stream } }
}

function message(time, outputTokens, turn = 1, step = 1, stream = []) {
  return {
    type: 'assistant/message',
    time,
    data: { turn, step, usage: { outputTokens }, stream },
  }
}

function firstTokenStream(time) {
  return [{ type: 'reasoning-chunks', time0: time, dt: [0], texts: ['token'] }]
}

test('extracts the first token from raw deltas and packed runs', () => {
  assert.equal(firstTokenTime([
    { type: 'chunk', time: 100, chunk: { type: 'block-start', index: 0, blockType: 'reasoning' } },
    { type: 'chunk', time: 110, chunk: { type: 'reasoning-delta', index: 0, text: '' } },
    { type: 'chunk', time: 120, chunk: { type: 'reasoning-delta', index: 0, text: 'x' } },
  ]), 120)
  assert.equal(firstTokenTime([
    { type: 'text-chunks', time0: 200, dt: [10, 20], texts: ['', '', 'hi'] },
  ]), 230)
  assert.equal(firstTokenTime([
    { type: 'tool-call-chunks', time0: 300, name: 'read', args: [], dt: [] },
  ]), 300)
  assert.equal(firstTokenTime([
    { type: 'tool-call-chunks', time0: 300, args: ['', '{"path":"x"}'], dt: [7] },
  ]), 307)
  assert.equal(firstTokenTime([]), undefined)
  assert.equal(firstTokenTime(undefined), undefined)
})

test('accumulates decode tokens and time for the current turn', () => {
  const tracker = createTurnSpeedTracker()
  const session = { id: 'session-a' }
  const send = (event) => tracker.onSessionEvent(session, event)

  send({ type: 'turn/start', time: 1000, data: { turn: 1 } })
  send({ type: 'step/start', time: 1000, data: { turn: 1, step: 1 } })
  send(attempt(firstTokenStream(1100)))
  send(message(2100, 100, 1, 1, firstTokenStream(1500)))
  send({ type: 'step/end', time: 2110, data: { turn: 1, step: 1 } })

  assert.deepEqual(tracker.forSession('session-a'), {
    turn: 1,
    outputTokens: 100,
    decodeMs: 1000,
    tps: 100,
  })

  send({ type: 'step/start', time: 3000, data: { turn: 1, step: 2 } })
  send(message(3600, 50, 1, 2, firstTokenStream(3100)))
  send({ type: 'step/end', time: 3610, data: { turn: 1, step: 2 } })

  assert.deepEqual(tracker.forSession('session-a'), {
    turn: 1,
    outputTokens: 150,
    decodeMs: 1500,
    tps: 100,
  })
})

test('keeps the completed turn speed and resets when a new turn starts', () => {
  const tracker = createTurnSpeedTracker()
  const session = { id: 'session-a' }
  const send = (event) => tracker.onSessionEvent(session, event)

  send({ type: 'step/start', time: 1000, data: { turn: 1, step: 1 } })
  send(message(2000, 80, 1, 1, firstTokenStream(1500)))
  send({ type: 'turn/end', time: 2010, data: { turn: 1, reason: { kind: 'completed' } } })
  assert.equal(tracker.forSession('session-a').tps, 160)

  send({ type: 'turn/start', time: 3000, data: { turn: 2 } })
  assert.equal(tracker.forSession('session-a'), null)
})

test('uses the first attempt token and counts a message without step/start', () => {
  const tracker = createTurnSpeedTracker()
  const session = { id: 'session-a' }
  const send = (event) => tracker.onSessionEvent(session, event)

  send({ type: 'step/start', time: 1000, data: { turn: 1, step: 1 } })
  send(attempt(firstTokenStream(5000)))
  send(message(10000, 10, 1, 1, firstTokenStream(9000)))
  send({ type: 'step/end', time: 10010, data: { turn: 1, step: 1 } })
  assert.equal(tracker.forSession('session-a').decodeMs, 5000)

  send({ type: 'step/start', time: 20000, data: { turn: 2, step: 1 } })
  send(message(21500, 40, 2, 1, firstTokenStream(20500)))
  send({ type: 'step/end', time: 21510, data: { turn: 2, step: 1 } })
  assert.deepEqual(tracker.forSession('session-a'), {
    turn: 2,
    outputTokens: 40,
    decodeMs: 1000,
    tps: 40,
  })

  send({ type: 'turn/start', time: 30000, data: { turn: 3 } })
  send(message(31600, 60, 3, 1, firstTokenStream(31000)))
  assert.deepEqual(tracker.forSession('session-a'), {
    turn: 3,
    outputTokens: 60,
    decodeMs: 600,
    tps: 100,
  })
})

test('ignores messages without a token or usage and can forget a session', () => {
  const tracker = createTurnSpeedTracker()
  const session = { id: 'session-a' }
  const send = (event) => tracker.onSessionEvent(session, event)

  send({ type: 'step/start', time: 1000, data: { turn: 1, step: 1 } })
  send({
    type: 'assistant/message',
    time: 2000,
    data: { turn: 1, step: 1, stream: [] },
  })
  send(message(3000, 50, 1, 1, []))
  assert.equal(tracker.forSession('session-a'), null)

  send({ type: 'step/start', time: 4000, data: { turn: 1, step: 2 } })
  send(message(5000, 20, 1, 2, firstTokenStream(4500)))
  assert.equal(tracker.forSession('session-a').tps, 40)
  tracker.forget('session-a')
  assert.equal(tracker.forSession('session-a'), null)
})
