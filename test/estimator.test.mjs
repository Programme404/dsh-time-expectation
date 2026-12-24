import assert from 'node:assert/strict'
import test from 'node:test'

import {
  buildEstimatorSystemPrompt,
  buildEstimatorUserMessage,
  estimateTask,
} from '../lib/estimator.js'
import { summarizeHistory } from '../lib/history.js'

function chunksFor(text, finishKind = 'stop') {
  return [
    { type: 'reasoning-delta', index: 0, text: '分析任务...' },
    { type: 'block-start', index: 1, blockType: 'text' },
    { type: 'text-delta', index: 1, text: text.slice(0, 10) },
    { type: 'text-delta', index: 1, text: text.slice(10) },
    { type: 'finish', reason: finishKind === 'stop' ? { kind: 'stop' } : { kind: finishKind } },
  ]
}

test('estimator prompt includes the task, recent context, and history calibration', () => {
  const history = summarizeHistory([{
    at: 1,
    messageId: 'old',
    complexity: 'moderate',
    estimatedSeconds: 120,
    actualMs: 240_000,
    outcome: 'completed',
  }])
  const system = buildEstimatorSystemPrompt(history)
  assert.match(system, /任务用时预估器/)
  assert.match(system, /不是只按提示词长度/)
  assert.match(system, /"medianRatio":2/)
  assert.match(system, /estimatedSeconds/)
  assert.match(system, /simple\|moderate\|complex\|very_complex/)

  const user = buildEstimatorUserMessage('帮我修复这个 bug', '用户：上次做了什么\n助手：改了文件')
  assert.match(user, /帮我修复这个 bug/)
  assert.match(user, /最近对话上下文/)
  assert.match(user, /改了文件/)
  assert.match(buildEstimatorSystemPrompt(summarizeHistory([])), /暂无历史/)
})

test('collects only text deltas and passes the selected model to llm.stream', async () => {
  const calls = []
  const llm = {
    stream(options) {
      calls.push(options)
      return (async function* () {
        for (const chunk of chunksFor('{"estimatedSeconds":95,"complexity":"moderate","reason":"单文件小改"}' )) yield chunk
      })()
    },
  }
  const result = await estimateTask({
    llm,
    modelSelection: { provider: 'demo', model: 'demo-chat' },
    sessionId: 'session-a',
    promptText: '修改一个文件里的文案，然后告诉我结果',
    recentContext: '',
    historySummary: summarizeHistory([]),
    signal: new AbortController().signal,
  })
  assert.deepEqual(result, { estimatedSeconds: 95, complexity: 'moderate', reason: '单文件小改' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].provider, 'demo')
  assert.equal(calls[0].model, 'demo-chat')
  assert.equal(calls[0].temperature, 0)
  assert.equal(calls[0].purpose, 'time-estimate')
  assert.equal(calls[0].tools, undefined)
  assert.equal(calls[0].messages[0].content[0].type, 'text')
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
    historySummary: summarizeHistory([]),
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
    historySummary: summarizeHistory([]),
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
    historySummary: summarizeHistory([]),
    timeoutMs: 20,
  }), /timeout/)
})
