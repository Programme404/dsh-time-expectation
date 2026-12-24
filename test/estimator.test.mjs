import assert from 'node:assert/strict'
import test from 'node:test'

import {
  ESTIMATE_MAX_PROMPT_CHARS,
  ESTIMATE_MAX_TOKENS,
  buildEstimatorSystemPrompt,
  buildEstimatorUserMessage,
  estimateTask,
} from '../lib/estimator.js'

const USAGE = {
  inputTokens: 120,
  cacheReadTokens: 880,
  cacheWriteTokens: 0,
  outputTokens: 42,
  totalTokens: 1042,
}

function chunksFor(text, { finishKind = 'stop', usage = USAGE } = {}) {
  return [
    { type: 'reasoning-delta', index: 0, text: '分析任务...' },
    { type: 'text-delta', index: 1, text: text.slice(0, 10) },
    { type: 'text-delta', index: 1, text: text.slice(10) },
    ...(usage === null ? [] : [{ type: 'usage', usage }]),
    { type: 'finish', reason: finishKind === 'stop' ? { kind: 'stop' } : { kind: finishKind } },
  ]
}

test('estimator prompt is static and keeps the task/context in one user message', () => {
  const system = buildEstimatorSystemPrompt()
  assert.match(system, /任务用时预估器/)
  assert.match(system, /不要只按提示词字数/)
  assert.match(system, /simple\|moderate\|complex\|very_complex/)
  assert.doesNotMatch(system, /medianRatio|历史|samples/)
  assert.equal(system, buildEstimatorSystemPrompt())
  assert.ok(system.length < 600)

  const user = buildEstimatorUserMessage('帮我修复这个 bug', '用户：上次做了什么\n助手：改了文件')
  assert.match(user, /帮我修复这个 bug/)
  assert.match(user, /最近上下文/)
  assert.match(user, /改了文件/)
  assert.equal(buildEstimatorUserMessage('帮我修复这个 bug', '用户：上次做了什么\n助手：改了文件'), user)

  const huge = buildEstimatorUserMessage('长'.repeat(ESTIMATE_MAX_PROMPT_CHARS + 100), 'x'.repeat(2000))
  assert.ok(huge.includes('…'))
  assert.ok(Array.from(huge).length < (ESTIMATE_MAX_PROMPT_CHARS + 900 + 200))
})

test('collects text and usage, uses the least reasoning effort and a bounded token budget', async () => {
  const calls = []
  const metadataCalls = []
  const llm = {
    resolveModelInfo(provider, model, signal) {
      metadataCalls.push({ provider, model, signal })
      return Promise.resolve({ reasoning: { efforts: [{ id: 'off' }, { id: 'high' }] } })
    },
    stream(options) {
      calls.push(options)
      return (async function* () {
        for (const chunk of chunksFor('{"estimatedSeconds":95,"complexity":"moderate","reason":"单文件小改"}')) yield chunk
      })()
    },
  }
  const result = await estimateTask({
    llm,
    modelSelection: { provider: 'demo', model: 'demo-chat' },
    sessionId: 'session-a',
    promptText: '修改一个文件里的文案，然后告诉我结果',
    recentContext: '',
    signal: new AbortController().signal,
  })
  assert.deepEqual(result, {
    estimatedSeconds: 95,
    complexity: 'moderate',
    reason: '单文件小改',
    usage: USAGE,
  })
  assert.equal(metadataCalls.length, 1)
  assert.equal(metadataCalls[0].provider, 'demo')
  assert.equal(metadataCalls[0].model, 'demo-chat')
  assert.ok(metadataCalls[0].signal instanceof AbortSignal)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].provider, 'demo')
  assert.equal(calls[0].model, 'demo-chat')
  assert.equal(calls[0].temperature, 0)
  assert.equal(calls[0].purpose, 'time-estimate')
  assert.equal(calls[0].reasoningEffort, 'off')
  assert.equal(calls[0].maxTokens, ESTIMATE_MAX_TOKENS)
  assert.equal(calls[0].tools, undefined)
  assert.equal(calls[0].system, buildEstimatorSystemPrompt())
  assert.equal(calls[0].messages.length, 1)
  assert.equal(calls[0].messages[0].content[0].type, 'text')
})

test('ignores unavailable model metadata and still performs the estimate', async () => {
  const calls = []
  const llm = {
    resolveModelInfo: () => Promise.reject(new Error('metadata unavailable')),
    stream(options) {
      calls.push(options)
      return (async function* () {
        for (const chunk of chunksFor('{"estimatedSeconds":95,"complexity":"moderate","reason":"单文件小改"}')) yield chunk
      })()
    },
  }
  const result = await estimateTask({
    llm,
    modelSelection: { provider: 'demo', model: 'demo-chat' },
    sessionId: 'session-a',
    promptText: '任务',
  })
  assert.equal(result.estimatedSeconds, 95)
  assert.equal(calls[0].reasoningEffort, undefined)
})

test('returns null usage when a provider does not report token accounting', async () => {
  const llm = {
    stream: () => (async function* () {
      for (const chunk of chunksFor('{"estimatedSeconds":95,"complexity":"moderate","reason":"单文件小改"}', { usage: null })) yield chunk
    })(),
  }
  const result = await estimateTask({
    llm,
    modelSelection: { provider: 'demo', model: 'demo-chat' },
    sessionId: 'session-a',
    promptText: '任务',
  })
  assert.equal(result.usage, null)
})

test('throws on missing model, invalid output, and stream errors', async () => {
  const badOutput = {
    stream: () => (async function* () {
      for (const chunk of chunksFor('这不是 JSON')) yield chunk
    })(),
  }
  const base = {
    llm: badOutput,
    modelSelection: { provider: 'demo', model: 'demo-chat' },
    sessionId: 'session-a',
    promptText: '任务',
  }
  await assert.rejects(() => estimateTask(base))
  await assert.rejects(() => estimateTask({ ...base, modelSelection: null }))

  const errorStream = {
    stream: () => (async function* () {
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'BAD', message: 'upstream failed' } } }
    })(),
  }
  await assert.rejects(() => estimateTask({ ...base, llm: errorStream }), /upstream failed/)
})

test('honors a bounded estimator timeout when the stream waits on abort', async () => {
  const slowLlm = {
    stream(options) {
      return (async function* () {
        await new Promise((_, reject) => {
          options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true })
        })
      })()
    },
  }
  await assert.rejects(() => estimateTask({
    llm: slowLlm,
    modelSelection: { provider: 'demo', model: 'demo-chat' },
    sessionId: 'session-a',
    promptText: '任务',
    timeoutMs: 20,
  }))
})

test('a non-cooperative stream cannot hang the estimator past its timeout', async () => {
  const hangingLlm = {
    stream() {
      return {
        [Symbol.asyncIterator]() {
          return {
            next: () => new Promise(() => {}),
            return: () => Promise.resolve({ done: true }),
          }
        },
      }
    },
  }
  await assert.rejects(() => estimateTask({
    llm: hangingLlm,
    modelSelection: { provider: 'demo', model: 'demo-chat' },
    sessionId: 'session-a',
    promptText: '任务',
    timeoutMs: 20,
  }), /timeout/)
})

test('a hanging model metadata lookup is also bounded by the estimator timeout', async () => {
  const llm = {
    resolveModelInfo: () => new Promise(() => {}),
    stream() {
      throw new Error('stream must not be reached after abort')
    },
  }
  await assert.rejects(() => estimateTask({
    llm,
    modelSelection: { provider: 'demo', model: 'demo-chat' },
    sessionId: 'session-a',
    promptText: '任务',
    timeoutMs: 20,
  }), /timeout/)
})
