import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'

import { apply, inject } from '../index.js'
import { SAMPLE_FILE } from '../lib/history.js'
import { countPromptChars } from '../lib/time.js'
import { trainCandidate } from '../lib/trainer.js'
import { USAGE_FILE } from '../lib/usage.js'
import { syntheticSamples } from './synthetic.mjs'

const USAGE = {
  inputTokens: 200,
  cacheReadTokens: 800,
  cacheWriteTokens: 0,
  outputTokens: 40,
  totalTokens: 1040,
}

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

function jsonStream(text) {
  return (async function* () {
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'usage', usage: USAGE }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })()
}

function mountHostTest(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-time-expectation-host-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const sampleFile = path.join(dir, SAMPLE_FILE)
  const usageFile = path.join(dir, USAGE_FILE)
  const sessionId = 'session-test'
  let events = []
  const session = { id: sessionId, snapshotEvents: () => events }
  let contextDefinition
  const routes = new Map()
  const listeners = new Map()
  const services = new Map()
  if (options.pauseReport !== undefined) services.set('pauseReport', options.pauseReport)
  if (options.configEditor !== undefined) services.set('configEditor', options.configEditor)
  const calls = []
  const responses = options.responses ?? ['{"estimatedSeconds":180,"complexity":"moderate","reason":"需要修改代码并验证"}']
  let responseIndex = 0
  const llm = options.llm ?? {
    resolveModelInfo: () => Promise.resolve({ reasoning: { efforts: [{ id: 'off' }, { id: 'high' }] } }),
    stream(request) {
      calls.push(request)
      const response = responses[Math.min(responseIndex, responses.length - 1)]
      responseIndex += 1
      return typeof response === 'function' ? response(request) : jsonStream(response)
    },
  }
  const ctx = {
    effect(setup) { return setup() },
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
    llm,
    on(name, listener) {
      if (!listeners.has(name)) listeners.set(name, [])
      listeners.get(name).push(listener)
      return () => {}
    },
    get(name) {
      return services.get(name)
    },
    fiber: options.fiber,
    logger: { warn() {} },
  }
  if (typeof options.beforeApply === 'function') options.beforeApply(dir)
  apply(ctx, {
    dataDir: options.dataDir === undefined ? dir : options.dataDir,
    autoTrain: false,
    estimateTimeoutMs: 2000,
    ...(options.config ?? {}),
  })

  const before = () => events.length
  const state = async () => {
    const response = await callRoute(routes.get('/api/time-expectation/state'), {
      url: `/api/time-expectation/state?sessionId=${sessionId}`,
    })
    assert.equal(response.status, 200)
    return response.body
  }
  const turnTimings = async () => {
    const response = await callRoute(routes.get('/api/time-expectation/turn-timings'), {
      url: `/api/time-expectation/turn-timings?sessionId=${sessionId}`,
    })
    assert.equal(response.status, 200)
    return response.body.turnTimings
  }

  return {
    ctx,
    calls,
    routes,
    sampleFile,
    usageFile,
    state,
    turnTimings,
    contextText: () => contextDefinition.text({ session }),
    setEvents: (next) => { events = next },
    pushEvent: (event) => { events = [...events, event] },
    before,
    emit: (name, payload) => {
      for (const listener of listeners.get(name) ?? []) listener(payload)
    },
    sessionEvent: (event) => {
      for (const listener of listeners.get('session/event') ?? []) listener(session, event)
    },
    preStep: async (messages, turn = 1, signal = new AbortController().signal, step = 1) => {
      const modelSelection = options.modelSelection ?? { provider: 'demo', model: 'demo-chat' }
      const payload = { agent: { id: sessionId, session }, messages, turn, step, signal, modelSelection }
      const list = listeners.get('agent/pre-step') ?? []
      let next = async () => ({ kind: 'enter', messages })
      for (let index = list.length - 1; index >= 0; index -= 1) {
        const downstream = next
        next = () => list[index](payload, downstream)
      }
      return next()
    },
    endTurn: (turn = 1, kind = 'completed', time = Date.now()) => {
      const event = { type: 'turn/end', seq: 999, time, data: { turn, reason: { kind } } }
      for (const listener of listeners.get('session/event') ?? []) listener(session, event)
    },
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const CONTINUED_PREFIX = '用户已输入新的指令，继续刚才暂停的任务。请保留之前的成果和上下文，并执行下面的新指令：\n\n'

function pauseReportStub() {
  const state = { active: false }
  return {
    state,
    service: {
      isPausing: () => state.active,
      parseContinuation(text) {
        if (typeof text !== 'string' || !text.startsWith(CONTINUED_PREFIX)) return null
        const instruction = text.slice(CONTINUED_PREFIX.length)
        return instruction === '' ? null : instruction
      },
    },
  }
}

function reportMessage(id = 'pause-report-1') {
  return {
    id,
    role: 'user',
    content: [{ type: 'text', text: '【暂停任务 · 当前成果汇报】' }],
    source: { kind: 'pause-report', form: 'notice', summary: 'Pause report request' },
  }
}

function continueMessage() {
  return {
    id: 'pause-continue-1',
    role: 'user',
    content: [{ type: 'text', text: '请继续刚才暂停的任务。' }],
    source: { kind: 'pause-report', form: 'notice', summary: 'Continue paused task' },
  }
}

function goalRoundMessage() {
  return {
    id: 'goal-round-1',
    role: 'user',
    content: [{ type: 'text', text: '继续当前 Goal 轮次。' }],
    source: { kind: 'goal', goalId: 'goal-1', revision: 1, round: 1 },
  }
}

function pauseAbort(host, turn) {
  host.sessionEvent({
    type: 'turn/end',
    seq: 999,
    time: Date.now(),
    data: { turn, reason: { kind: 'aborted', reason: { kind: 'user' } } },
  })
}

async function callRoute(route, {
  method = 'GET',
  url,
  remoteAddress = '127.0.0.1',
  host = '127.0.0.1:58633',
  origin,
  principalKind = 'owner',
  body,
  contentType,
} = {}) {
  const headers = { host }
  if (origin !== undefined) headers.origin = origin
  if (body !== undefined) headers['content-type'] = contentType ?? 'application/json'
  const req = Readable.from(body === undefined ? [] : [typeof body === 'string' ? body : JSON.stringify(body)])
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
  const peer = principalKind === null ? undefined : { principal: { kind: principalKind } }
  await route.handler(req, res, peer)
  return { status, body: JSON.parse(raw) }
}

test('waits for the model estimate before the first step and injects its complexity-based result', async (t) => {
  let releaseEstimate
  const llm = {
    stream() {
      return (async function* () {
        await new Promise((resolve) => { releaseEstimate = resolve })
        yield { type: 'text-delta', index: 0, text: '{"estimatedSeconds":420,"complexity":"complex","reason":"跨文件修改并做验证"}' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
  const host = mountHostTest(t, { llm })
  const first = humanEvent(101, '请把这个模块重构成新接口并补齐测试')
  const pending = host.preStep([first.data])
  await new Promise((resolve) => setTimeout(resolve, 10))

  let state = await host.state()
  assert.equal(state.current.status, 'estimating')
  assert.equal(state.current.estimatedSeconds, null)
  assert.equal(host.contextText(), '')

  releaseEstimate()
  const decision = await pending
  assert.equal(decision.kind, 'enter')
  // The message still is not in the Session log, proving the estimate used the claimed batch.
  assert.equal(host.before(), 0)

  state = await host.state()
  assert.equal(state.current.status, 'estimated')
  assert.equal(state.current.estimatedSeconds, 420)
  assert.equal(state.current.complexity, 'complex')
    assert.equal(state.current.fallback, false)
  const context = host.contextText()
  assert.match(context, /本轮处理时间预估/)
  assert.match(context, /约需 7 分钟/)
  assert.match(context, /复杂任务/)
  assert.match(context, /不是硬性截止时间/)
})

test('records actual time, keeps the cloud prompt cacheable, and reports token/cache usage', async (t) => {
  const host = mountHostTest(t, {
    responses: [
      '{"estimatedSeconds":20,"complexity":"simple","reason":"简单解释"}',
      '{"estimatedSeconds":15,"complexity":"simple","reason":"同一类问题"}',
    ],
  })
  const first = humanEvent(1, '解释一下这个术语')
  await host.preStep([first.data], 1)
  await new Promise((resolve) => setTimeout(resolve, 15))
  host.endTurn(1, 'completed')

  let state = await host.state()
  assert.equal(state.current.status, 'done')
  assert.equal(state.current.outcome, 'completed')
  assert.ok(state.current.actualMs >= 10)
  assert.equal(state.current.historyRecorded, true)
  assert.equal(state.history.samples, 1)
  assert.equal(state.history.byComplexity.simple.count, 1)
  assert.equal(fs.existsSync(host.sampleFile), true)

  const saved = fs.readFileSync(host.sampleFile, 'utf8').trim().split(/\r?\n/).map((line) => JSON.parse(line))
  assert.equal(saved.length, 1)
  assert.equal(saved[0].complexity, 'simple')
  assert.equal(saved[0].baseSeconds, 20)
  assert.equal(saved[0].featureVersion, 'v1')
  assert.equal(saved[0].features.length, 18)

  const second = humanEvent(2, '还是这个术语，换个说法解释')
  await host.preStep([second.data], 2)
  assert.equal(host.calls.length, 2)
  assert.equal(host.calls[0].provider, 'demo')
  assert.equal(host.calls[0].model, 'demo-chat')
  assert.equal(host.calls[0].system, host.calls[1].system)
  assert.doesNotMatch(host.calls[1].system, /"samples":|medianRatio|"history"/)
  assert.equal(host.calls[0].reasoningEffort, 'off')
  assert.equal(host.calls[1].reasoningEffort, 'off')
  assert.equal(host.calls[1].maxTokens, 512)
  assert.match(host.calls[1].messages[0].content[0].text, /换个说法解释/)
  assert.match(host.contextText(), /约需 15 秒/)
  const finalState = await host.state()
  assert.equal(finalState.current.status, 'estimated')
  assert.equal(finalState.current.estimateProvider, 'demo')
  assert.equal(finalState.current.estimateModel, 'demo-chat')
  assert.equal(finalState.usage.calls, 2)
  assert.equal(finalState.usage.successfulCalls, 2)
  assert.equal(finalState.usage.cacheReported, true)
  assert.equal(finalState.usage.cacheHitRate, 0.8)
  assert.equal(finalState.usage.medianPromptTokens, 1000)
  assert.equal(finalState.usage.medianOutputTokens, 40)
})

test('uses a separately configured estimator provider and model', async (t) => {
  const host = mountHostTest(t, {
    config: { estimateProvider: 'estimate-provider', estimateModel: 'estimate-model' },
    modelSelection: { provider: 'task-provider', model: 'task-model' },
  })
  const decision = await host.preStep([humanEvent(1, '使用独立模型估算这个任务').data], 1)
  assert.equal(decision.kind, 'enter')
  assert.equal(host.calls.length, 1)
  assert.equal(host.calls[0].provider, 'estimate-provider')
  assert.equal(host.calls[0].model, 'estimate-model')
  const state = await host.state()
  assert.equal(state.current.estimateProvider, 'estimate-provider')
  assert.equal(state.current.estimateModel, 'estimate-model')

  const usage = fs.readFileSync(host.usageFile, 'utf8').trim().split(/\r?\n/).map((line) => JSON.parse(line))
  assert.equal(usage.length, 1)
  assert.equal(usage[0].provider, 'estimate-provider')
  assert.equal(usage[0].model, 'estimate-model')
})

test('inherits unset estimator provider and model fields from the task selection', async (t) => {
  const modelOnly = mountHostTest(t, {
    config: { estimateModel: 'estimate-model' },
    modelSelection: { provider: 'task-provider', model: 'task-model' },
  })
  await modelOnly.preStep([humanEvent(1, '只配置估算模型').data], 1)
  assert.equal(modelOnly.calls[0].provider, 'task-provider')
  assert.equal(modelOnly.calls[0].model, 'estimate-model')
  let state = await modelOnly.state()
  assert.equal(state.current.estimateProvider, 'task-provider')
  assert.equal(state.current.estimateModel, 'estimate-model')

  const providerOnly = mountHostTest(t, {
    config: { estimateProvider: 'estimate-provider' },
    modelSelection: { provider: 'task-provider', model: 'task-model' },
  })
  await providerOnly.preStep([humanEvent(1, '只配置估算提供商').data], 1)
  assert.equal(providerOnly.calls[0].provider, 'estimate-provider')
  assert.equal(providerOnly.calls[0].model, 'task-model')
  state = await providerOnly.state()
  assert.equal(state.current.estimateProvider, 'estimate-provider')
  assert.equal(state.current.estimateModel, 'task-model')
})

test('falls back when the configured estimator model is unavailable', async (t) => {
  const llm = {
    stream() {
      return (async function* () {
        yield {
          type: 'finish',
          reason: {
            kind: 'error',
            failure: { code: 'NO_ADAPTER', message: 'estimator provider is unavailable' },
          },
        }
      })()
    },
  }
  const host = mountHostTest(t, {
    config: { estimateProvider: 'missing-provider', estimateModel: 'missing-model' },
    modelSelection: { provider: 'task-provider', model: 'task-model' },
    llm,
  })
  const decision = await host.preStep([humanEvent(1, '配置了不可用的估算模型').data], 1)
  assert.equal(decision.kind, 'enter')
  const state = await host.state()
  assert.equal(state.current.fallback, true)
  assert.equal(state.current.estimateProvider, 'missing-provider')
  assert.equal(state.current.estimateModel, 'missing-model')
  assert.match(state.current.estimatorError, /NO_ADAPTER/)
})

test('excludes blocking waits for user decisions from actual duration', async (t) => {
  const host = mountHostTest(t)
  await host.preStep([humanEvent(1, '需要我确认后继续').data], 1)
  const agent = { id: 'session-test' }
  host.emit('agent/paused', { agent, id: 'wait-approval' })
  await new Promise((resolve) => setTimeout(resolve, 25))
  host.emit('agent/resumed', { agent, id: 'wait-approval' })
  host.endTurn(1, 'completed')

  const state = await host.state()
  assert.equal(state.current.status, 'done')
  assert.ok(state.current.waitingMs >= 20, `waitingMs=${state.current.waitingMs}`)
  assert.ok(state.current.wallMs >= state.current.waitingMs)
  assert.equal(state.current.actualMs, state.current.wallMs - state.current.waitingMs)
  assert.ok(state.current.actualMs < state.current.wallMs)

  const saved = fs.readFileSync(host.sampleFile, 'utf8').trim().split(/\r?\n/).map((line) => JSON.parse(line))
  assert.equal(saved[0].wallMs, state.current.wallMs)
  assert.equal(saved[0].waitingMs, state.current.waitingMs)
  assert.equal(saved[0].actualMs, state.current.actualMs)

  const timings = await host.turnTimings()
  assert.equal(timings.length, 1)
  assert.equal(timings[0].turn, 1)
  assert.equal(timings[0].actualMs, timings[0].wallMs - timings[0].waitingMs)
  assert.equal(timings[0].waitingMs, state.current.waitingMs)
  assert.equal(timings[0].outcome, 'completed')
})

test('excludes network retry backoff waits from the task duration', async (t) => {
  const host = mountHostTest(t)
  await host.preStep([humanEvent(1, '模型请求遇到网络错误后重试').data], 1)
  const started = Date.now()
  host.sessionEvent({
    type: 'llm/retry',
    time: started,
    data: {
      retryId: 'retry-chain',
      turn: 1,
      step: 1,
      provider: 'demo',
      mode: 'normal',
      policyKey: 'policy',
      retry: 1,
      maxRetries: 3,
      delayMs: 50,
      failure: { code: 'NETWORK', message: 'socket reset' },
    },
  })
  await new Promise((resolve) => setTimeout(resolve, 25))
  host.sessionEvent({
    type: 'llm/retry-started',
    time: started + 25,
    data: { retryId: 'retry-chain', turn: 1, step: 1, retry: 1 },
  })
  host.endTurn(1, 'completed')

  const state = await host.state()
  assert.ok(state.current.waitingMs >= 20, `waitingMs=${state.current.waitingMs}`)
  assert.ok(state.current.waitingMs <= state.current.wallMs)
  assert.equal(state.current.actualMs, state.current.wallMs - state.current.waitingMs)

  const timings = await host.turnTimings()
  assert.equal(timings.length, 1)
  assert.equal(timings[0].waitingMs, state.current.waitingMs)
  assert.equal(timings[0].actualMs, timings[0].wallMs - timings[0].waitingMs)
})

test('does not persist completion annotations for turns without waits or with stopped endings', async (t) => {
  const host = mountHostTest(t)
  await host.preStep([humanEvent(1, '没有等待的普通任务').data], 1)
  host.endTurn(1, 'completed')
  assert.deepEqual(await host.turnTimings(), [])

  await host.preStep([humanEvent(2, '等待后中途停止的任务').data], 2)
  const agent = { id: 'session-test' }
  host.emit('agent/paused', { agent, id: 'wait-stop' })
  await new Promise((resolve) => setTimeout(resolve, 20))
  host.emit('agent/resumed', { agent, id: 'wait-stop' })
  host.endTurn(2, 'aborted')
  assert.deepEqual(await host.turnTimings(), [])
})

test('reports the current turn output speed and resets it for the next turn', async (t) => {
  const host = mountHostTest(t)
  host.sessionEvent({ type: 'turn/start', time: 1000, data: { turn: 1 } })
  host.sessionEvent({ type: 'step/start', time: 1000, data: { turn: 1, step: 1 } })
  host.sessionEvent({
    type: 'assistant/message',
    time: 2000,
    data: {
      turn: 1,
      step: 1,
      usage: { outputTokens: 100 },
      stream: [{ type: 'reasoning-chunks', time0: 1500, dt: [0], texts: ['token'] }],
    },
  })
  host.sessionEvent({ type: 'step/end', time: 2001, data: { turn: 1, step: 1 } })

  let state = await host.state()
  assert.deepEqual(state.turnSpeed, {
    turn: 1,
    outputTokens: 100,
    decodeMs: 500,
    tps: 200,
  })

  host.sessionEvent({ type: 'turn/end', time: 2002, data: { turn: 1, reason: { kind: 'completed' } } })
  state = await host.state()
  assert.equal(state.turnSpeed.turn, 1)
  assert.equal(state.turnSpeed.tps, 200)

  host.sessionEvent({ type: 'turn/start', time: 3000, data: { turn: 2 } })
  state = await host.state()
  assert.equal(state.turnSpeed, null)
})

test('exposes active elapsed time for the remaining-minute estimate', async (t) => {
  const host = mountHostTest(t)
  await host.preStep([humanEvent(1, '查看当前已经用了多少时间').data], 1)
  const running = await host.state()
  assert.ok(Number.isFinite(running.current.elapsedMs))
  await sleep(20)
  const later = await host.state()
  assert.ok(later.current.elapsedMs >= running.current.elapsedMs)
  host.endTurn(1, 'completed')
  const done = await host.state()
  assert.equal(done.current.elapsedMs, done.current.actualMs)
})

test('expands $DSH_HOME in the configured data directory', async (t) => {
  const dshHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-home-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = dshHome
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    fs.rmSync(dshHome, { recursive: true, force: true })
  })
  const host = mountHostTest(t, { dataDir: '$DSH_HOME/time-expectation' })
  await host.preStep([humanEvent(1, '配置目录使用占位符').data], 1)
  host.endTurn(1, 'completed')
  assert.equal(fs.existsSync(path.join(dshHome, 'time-expectation', SAMPLE_FILE)), true)
})

test('keeps an in-flight timing record across a same-process plugin reload', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-time-reload-'))
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }))
  const first = mountHostTest(t, { dataDir })
  await first.preStep([humanEvent(1, '插件重载后继续统计本轮用时').data], 1)
  const before = await first.state()
  assert.equal(before.current.status, 'estimated')

  const second = mountHostTest(t, { dataDir })
  const restored = await second.state()
  assert.equal(restored.current.status, 'estimated')
  assert.equal(restored.current.turn, 1)
  assert.equal(restored.current.estimatedSeconds, before.current.estimatedSeconds)
  assert.ok(Number.isFinite(restored.current.elapsedMs))

  second.endTurn(1, 'completed')
  const done = await second.state()
  assert.equal(done.current.status, 'done')
  assert.equal(done.current.outcome, 'completed')
  assert.equal(done.current.historyRecorded, true)
  assert.ok(done.current.actualMs >= before.current.elapsedMs)
})

test('falls back safely when model estimation fails and never blocks the task', async (t) => {
  const host = mountHostTest(t, { responses: ['not a JSON estimate'] })
  const first = humanEvent(1, '帮我检查这段很长的说明')
  const decision = await host.preStep([first.data], 1)
  assert.equal(decision.kind, 'enter')
  const state = await host.state()
  assert.equal(state.current.status, 'estimated')
  assert.equal(state.current.fallback, true)
  assert.ok(state.current.estimatedSeconds >= 30)
  assert.match(host.contextText(), /模型估算暂不可用/)

  host.endTurn(1, 'completed')
  const after = await host.state()
  assert.equal(after.current.status, 'done')
  assert.equal(after.current.historyRecorded, false)
  assert.equal(after.history.samples, 0)
})

test('does not add aborted tasks to the duration history', async (t) => {
  const host = mountHostTest(t)
  await host.preStep([humanEvent(1, '一个任务').data], 1)
  host.endTurn(1, 'aborted')
  const state = await host.state()
  assert.equal(state.current.status, 'done')
  assert.equal(state.current.outcome, 'aborted')
  assert.equal(state.current.historyRecorded, false)
  assert.equal(state.history.samples, 0)
})

test('manual pause freezes timing and a new instruction merges the earlier prompt and time', async (t) => {
  const pause = pauseReportStub()
  const host = mountHostTest(t, {
    pauseReport: pause.service,
    responses: [
      '{"estimatedSeconds":120,"complexity":"moderate","reason":"先完成原任务"}',
      '{"estimatedSeconds":180,"complexity":"complex","reason":"加入新的修改要求"}',
    ],
  })
  const original = '请先完成暂停插件与时间预期'
  await host.preStep([humanEvent(1, original).data], 1)
  const preStart = Date.now()
  await sleep(120)
  pause.state.active = true
  pauseAbort(host, 1)
  const preObserved = Date.now() - preStart

  let state = await host.state()
  assert.equal(state.current.status, 'paused')
  assert.equal(state.current.turn, 1)
  assert.equal(state.current.actualMs, null)
  assert.equal(state.current.estimatedSeconds, 120)
  assert.equal(state.history.samples, 0)
  assert.equal(host.contextText(), '')

  pause.state.active = false
  await host.preStep([reportMessage()], 2)
  host.endTurn(2, 'completed')
  state = await host.state()
  assert.equal(state.current.status, 'paused')
  assert.equal(state.current.turn, 1)
  assert.equal(state.history.samples, 0)
  assert.equal(host.contextText(), '')

  await sleep(300)
  const instruction = '同时把暂停前的提示词和时间计入统计'
  await host.preStep([humanEvent(3, `${CONTINUED_PREFIX}${instruction}`).data], 3)
  state = await host.state()
  assert.equal(state.current.status, 'estimated')
  assert.equal(state.current.turn, 3)
  assert.equal(state.current.estimatedSeconds, 180)
  assert.equal(state.current.chars, countPromptChars(`${original}\n\n${instruction}`))
  assert.match(host.contextText(), /约需 3 分钟/)
  assert.equal(host.calls.length, 2)
  const sent = host.calls[1].messages[0].content[0].text
  assert.match(sent, /请先完成暂停插件与时间预期/)
  assert.match(sent, /同时把暂停前的提示词和时间计入统计/)

  const postStart = Date.now()
  await sleep(40)
  const postObserved = Date.now() - postStart
  host.endTurn(3, 'completed')
  const final = await host.state()
  assert.equal(final.current.status, 'done')
  assert.equal(final.current.outcome, 'completed')
  assert.equal(final.current.actualMs, final.current.wallMs)
  assert.equal(final.history.samples, 1)

  const saved = fs.readFileSync(host.sampleFile, 'utf8').trim().split(/\r?\n/).map((line) => JSON.parse(line))
  assert.equal(saved.length, 1)
  assert.equal(saved[0].messageId, 'm-1')
  assert.equal(saved[0].chars, countPromptChars(`${original}\n\n${instruction}`))
  assert.equal(saved[0].actualMs, final.current.actualMs)
  assert.ok(
    final.current.actualMs >= preObserved + postObserved - 5,
    `actualMs=${final.current.actualMs} observed=${preObserved}+${postObserved}`,
  )
  assert.ok(
    final.current.actualMs < preObserved + postObserved + 200,
    `paused interval leaked into actualMs=${final.current.actualMs}`,
  )
})

for (const [label, source] of [
  ['pause continue notice', continueMessage],
  ['resumed goal round', goalRoundMessage],
]) {
  test(`continuing on a ${label} resumes the same estimate without re-estimating`, async (t) => {
    const pause = pauseReportStub()
    const host = mountHostTest(t, {
      pauseReport: pause.service,
      responses: ['{"estimatedSeconds":120,"complexity":"moderate","reason":"继续原任务"}'],
    })
    await host.preStep([humanEvent(1, '会暂停后继续的长任务').data], 1)
    const preStart = Date.now()
    await sleep(80)
    pause.state.active = true
    pauseAbort(host, 1)
    const preObserved = Date.now() - preStart

    pause.state.active = false
    await host.preStep([reportMessage()], 2)
    host.endTurn(2, 'completed')
    let state = await host.state()
    assert.equal(state.current.status, 'paused')
    assert.equal(state.history.samples, 0)

    await sleep(250)
    await host.preStep([source()], 3)
    state = await host.state()
    assert.equal(state.current.status, 'estimated')
    assert.equal(state.current.turn, 3)
    assert.equal(state.current.estimatedSeconds, 120)
    assert.equal(host.calls.length, 1)

    const postStart = Date.now()
    await sleep(30)
    const postObserved = Date.now() - postStart
    host.endTurn(3, 'completed')
    const final = await host.state()
    assert.equal(final.current.status, 'done')
    assert.equal(final.current.outcome, 'completed')
    assert.equal(final.current.historyRecorded, true)
    assert.equal(host.calls.length, 1)
    assert.ok(
      final.current.actualMs >= preObserved + postObserved - 5,
      `actualMs=${final.current.actualMs} observed=${preObserved}+${postObserved}`,
    )
    assert.ok(
      final.current.actualMs < preObserved + postObserved + 150,
      `paused interval leaked into actualMs=${final.current.actualMs}`,
    )
  })
}

test('does not invoke the estimator on later steps of an already estimated turn', async (t) => {
  const host = mountHostTest(t)
  await host.preStep([humanEvent(1, '后续 step 不应重复估算').data], 1, new AbortController().signal, 2)
  assert.equal(host.calls.length, 0)
  assert.equal((await host.state()).current, null)
})

test('requires an owner peer and validates GET state and session ids', async (t) => {
  assert.deepEqual(inject, ['systemPrompt', 'webServer', 'llm'])
  const host = mountHostTest(t)
  const state = host.routes.get('/api/time-expectation/state')
  const timings = host.routes.get('/api/time-expectation/turn-timings')
  assert.equal(state.auth, 'required')
  assert.equal(timings.auth, 'required')
  assert.equal((await callRoute(state, { url: '/api/time-expectation/state?sessionId=session-test' })).status, 200)
  assert.equal((await callRoute(state, { url: '/api/time-expectation/state?sessionId=session-test', principalKind: 'guest' })).status, 403)
  assert.equal((await callRoute(state, { url: '/api/time-expectation/state?sessionId=session-test', principalKind: null })).status, 403)
  assert.equal((await callRoute(state, { url: '/api/time-expectation/state?sessionId=session-test', method: 'POST' })).status, 405)
  assert.equal((await callRoute(state, { url: '/api/time-expectation/state?sessionId=' })).status, 400)
  assert.equal((await callRoute(timings, { url: '/api/time-expectation/turn-timings?sessionId=session-test', principalKind: 'guest' })).status, 403)
  assert.deepEqual(
    (await callRoute(timings, { url: '/api/time-expectation/turn-timings?sessionId=session-test' })).body.turnTimings,
    [],
  )
  assert.equal((await callRoute(timings, { url: '/api/time-expectation/turn-timings?sessionId=session-test', method: 'POST' })).status, 405)
  assert.equal((await callRoute(timings, { url: '/api/time-expectation/turn-timings?sessionId=' })).status, 400)
})

test('accepts remote owner requests admitted by DSH', async (t) => {
  const host = mountHostTest(t)
  const state = host.routes.get('/api/time-expectation/state')
  const timings = host.routes.get('/api/time-expectation/turn-timings')
  // DSH Connection checks Host, Origin and credentials before the route
  // handler runs; a remote request that reaches this handler is owner-only here.
  const remote = {
    remoteAddress: '192.168.1.4',
    host: 'dsh.example.test:3080',
    origin: 'http://dsh.example.test:3080',
  }
  assert.equal((await callRoute(state, { url: '/api/time-expectation/state?sessionId=session-test', ...remote })).status, 200)
  assert.deepEqual(
    (await callRoute(timings, { url: '/api/time-expectation/turn-timings?sessionId=session-test', ...remote })).body.turnTimings,
    [],
  )
  assert.equal((await callRoute(state, { url: '/api/time-expectation/state?sessionId=session-test', ...remote, principalKind: 'guest' })).status, 403)
})

test('lists the DSH estimator model catalog and the configured override', async (t) => {
  const llm = {
    listProviders: () => [
      { id: 'deepseek-official', name: 'DeepSeek' },
      { id: 'nccsec', name: 'NCCSEC' },
      { id: 'broken', name: 'Broken' },
    ],
    async listModels(provider) {
      if (provider === 'deepseek-official') {
        return [
          { id: 'deepseek-flash', name: 'DeepSeek Flash' },
          { id: 'deepseek-flash', name: 'Duplicate entry' },
        ]
      }
      if (provider === 'nccsec') return [{ id: 'cyber-model-1' }]
      throw new Error('catalog offline')
    },
  }
  const host = mountHostTest(t, {
    llm,
    config: { estimateProvider: 'nccsec', estimateModel: 'cyber-model-1' },
  })
  const route = host.routes.get('/api/time-expectation/estimator-model')
  assert.equal(route.auth, 'required')

  const response = await callRoute(route, { url: '/api/time-expectation/estimator-model' })
  assert.equal(response.status, 200)
  assert.equal(response.body.ok, true)
  assert.equal(response.body.canSave, false)
  assert.deepEqual(response.body.configured, { provider: 'nccsec', model: 'cyber-model-1' })
  assert.deepEqual(response.body.providers, [
    {
      id: 'deepseek-official',
      name: 'DeepSeek',
      models: [{ id: 'deepseek-flash', name: 'DeepSeek Flash' }],
    },
    {
      id: 'nccsec',
      name: 'NCCSEC',
      models: [{ id: 'cyber-model-1', name: 'cyber-model-1' }],
    },
    { id: 'broken', name: 'Broken', models: [], error: 'catalog offline' },
  ])
  assert.equal((await callRoute(route, {
    url: '/api/time-expectation/estimator-model',
    principalKind: 'guest',
  })).status, 403)
  assert.equal((await callRoute(route, {
    url: '/api/time-expectation/estimator-model',
    method: 'PUT',
  })).status, 405)
})

test('saves estimator choices and clears them to follow the task model', async (t) => {
  const edits = []
  const entry = { options: { id: 'time-expectation', name: 'dsh-time-expectation', config: {} } }
  const configEditor = {
    async edit(target, change) {
      assert.equal(target, entry)
      edits.push(change({
        dataDir: 'custom',
        estimateProvider: 'old-provider',
        estimateModel: 'old-model',
        autoTrain: false,
      }, {}))
    },
  }
  const llm = {
    listProviders: () => [{ id: 'nccsec', name: 'NCCSEC' }],
    listModels: async () => [{ id: 'cyber-model-1', name: 'cyber-model-1' }],
  }
  const host = mountHostTest(t, { llm, configEditor, fiber: { entry } })
  const route = host.routes.get('/api/time-expectation/estimator-model')
  const url = '/api/time-expectation/estimator-model'

  const before = await callRoute(route, { url })
  assert.equal(before.status, 200)
  assert.equal(before.body.canSave, true)
  assert.deepEqual(before.body.configured, { provider: null, model: null })

  const saved = await callRoute(route, {
    method: 'POST',
    url,
    body: { provider: 'nccsec', model: 'cyber-model-1' },
  })
  assert.equal(saved.status, 200)
  assert.deepEqual(saved.body.configured, { provider: 'nccsec', model: 'cyber-model-1' })
  assert.deepEqual(edits[0], {
    dataDir: 'custom',
    estimateProvider: 'nccsec',
    estimateModel: 'cyber-model-1',
    autoTrain: false,
  })

  const cleared = await callRoute(route, {
    method: 'POST',
    url,
    body: { provider: null, model: null },
  })
  assert.equal(cleared.status, 200)
  assert.deepEqual(cleared.body.configured, { provider: null, model: null })
  assert.deepEqual(edits[1], { dataDir: 'custom', autoTrain: false })
})

test('rejects estimator selections that DSH no longer lists', async (t) => {
  let edits = 0
  const configEditor = { async edit() { edits += 1 } }
  const llm = {
    listProviders: () => [{ id: 'nccsec', name: 'NCCSEC' }],
    listModels: async (provider) => {
      if (provider === 'nccsec') return [{ id: 'cyber-model-1', name: 'cyber-model-1' }]
      throw new Error('unexpected provider lookup')
    },
  }
  const host = mountHostTest(t, { llm, configEditor, fiber: { entry: {} } })
  const route = host.routes.get('/api/time-expectation/estimator-model')
  const url = '/api/time-expectation/estimator-model'
  const post = (body, contentType) => callRoute(route, {
    method: 'POST',
    url,
    body,
    ...(contentType === undefined ? {} : { contentType }),
  })

  const unknownProvider = await post({ provider: 'missing-provider', model: 'cyber-model-1' })
  assert.equal(unknownProvider.status, 400)
  assert.equal(unknownProvider.body.error, 'UNKNOWN_PROVIDER')
  const unknownModel = await post({ provider: 'nccsec', model: 'missing-model' })
  assert.equal(unknownModel.status, 400)
  assert.equal(unknownModel.body.error, 'UNKNOWN_MODEL')
  const invalidSelection = await post({ provider: 'nccsec', model: '' })
  assert.equal(invalidSelection.status, 400)
  assert.equal(invalidSelection.body.error, 'INVALID_SELECTION')
  const malformed = await post('{')
  assert.equal(malformed.status, 400)
  assert.equal(malformed.body.error, 'INVALID_BODY')
  const wrongType = await post({ provider: 'nccsec', model: 'cyber-model-1' }, 'text/plain')
  assert.equal(wrongType.status, 415)
  assert.equal(edits, 0)
})

test('reports when estimator settings cannot be saved in the current profile', async (t) => {
  const llm = { listProviders: () => [], listModels: async () => [] }
  const host = mountHostTest(t, { llm })
  const route = host.routes.get('/api/time-expectation/estimator-model')
  const url = '/api/time-expectation/estimator-model'
  assert.equal((await callRoute(route, { url })).body.canSave, false)
  const response = await callRoute(route, {
    method: 'POST',
    url,
    body: { provider: null, model: null },
  })
  assert.equal(response.status, 409)
  assert.equal(response.body.error, 'SAVE_UNAVAILABLE')
})

test('reports a config editor rejection from the estimator save route', async (t) => {
  const llm = {
    listProviders: () => [{ id: 'nccsec', name: 'NCCSEC' }],
    listModels: async () => [{ id: 'cyber-model-1', name: 'cyber-model-1' }],
  }
  const configEditor = {
    async edit() {
      throw new Error('configuration for time-expectation is overridden by a higher layer')
    },
  }
  const host = mountHostTest(t, { llm, configEditor, fiber: { entry: {} } })
  const route = host.routes.get('/api/time-expectation/estimator-model')
  const response = await callRoute(route, {
    method: 'POST',
    url: '/api/time-expectation/estimator-model',
    body: { provider: 'nccsec', model: 'cyber-model-1' },
  })
  assert.equal(response.status, 500)
  assert.equal(response.body.error, 'INTERNAL')
  assert.match(response.body.message, /higher layer/)
})

test('bounds provider model listing by a timeout', async (t) => {
  const llm = {
    listProviders: () => [{ id: 'slow', name: 'Slow' }],
    listModels: () => new Promise(() => {}),
  }
  const host = mountHostTest(t, { llm })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.after(() => t.mock.timers.reset())
  const route = host.routes.get('/api/time-expectation/estimator-model')
  const pending = callRoute(route, { url: '/api/time-expectation/estimator-model' })
  await new Promise((resolve) => setImmediate(resolve))
  t.mock.timers.tick(5000)
  const response = await pending
  assert.equal(response.status, 200)
  assert.equal(response.body.providers.length, 1)
  assert.deepEqual(response.body.providers[0].models, [])
  assert.match(response.body.providers[0].error, /model list timed out after 5000ms/)
})

test('uses a locally trained calibration model when one has passed validation', async (t) => {
  const host = mountHostTest(t, {
    beforeApply(dir) {
      const trained = trainCandidate(syntheticSamples(80))
      assert.equal(trained.accepted, true)
      fs.writeFileSync(path.join(dir, 'model.v1.json'), JSON.stringify(trained.model))
    },
  })
  const first = humanEvent(1, '请检查并修改这个模块，然后运行测试')
  await host.preStep([first.data], 1)
  const state = await host.state()
  assert.equal(state.model.sampleCount, 80)
  assert.equal(state.current.calibration.source, 'mlp')
  assert.equal(state.current.calibration.modelSampleCount, 80)
  assert.equal(state.current.baseSeconds, 180)
  assert.ok(Number.isFinite(state.current.estimatedSeconds))
  assert.ok(state.current.estimatedSeconds >= 5 && state.current.estimatedSeconds <= 86400)
  assert.ok(state.current.calibration.blendAlpha > 0)
})
