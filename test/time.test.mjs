import assert from 'node:assert/strict'
import test from 'node:test'

import {
  buildTaskContextText,
  countPromptChars,
  fallbackEstimateSeconds,
  formatDurationZh,
  normalizeComplexity,
  parseEstimateOutput,
} from '../lib/time.js'

test('counts trimmed prompt characters by Unicode code point', () => {
  assert.equal(countPromptChars(''), 0)
  assert.equal(countPromptChars('   \n  '), 0)
  assert.equal(countPromptChars(' 你 好\n世界 '), 6)
  assert.equal(countPromptChars('😀 a'), 3)
})

test('parses strict JSON, fenced JSON, and JSON surrounded by prose', () => {
  assert.deepEqual(
    parseEstimateOutput('{"estimatedSeconds":180,"complexity":"moderate","reason":"需要修改两个文件并跑测试"}'),
    { estimatedSeconds: 180, complexity: 'moderate', reason: '需要修改两个文件并跑测试' },
  )
  assert.deepEqual(
    parseEstimateOutput('```json\n{"estimatedSeconds": 25, "complexity": "simple", "reason": "概念解释"}\n```'),
    { estimatedSeconds: 25, complexity: 'simple', reason: '概念解释' },
  )
  assert.deepEqual(
    parseEstimateOutput('分析结果如下：{"estimated_seconds": 900, "complexity": "complex", "reason": "多步骤"}' + ' 完毕'),
    { estimatedSeconds: 900, complexity: 'complex', reason: '多步骤' },
  )
  assert.deepEqual(
    parseEstimateOutput('{"minutes": 2.5, "complexity": "normal", "reason": "顺手改一下"}'),
    { estimatedSeconds: 150, complexity: 'moderate', reason: '顺手改一下' },
  )
})

test('rejects malformed or out-of-range estimate output', () => {
  for (const bad of [
    '',
    'not json',
    '[]',
    '{"estimatedSeconds": 0, "complexity": "simple"}',
    '{"estimatedSeconds": 90000, "complexity": "simple"}',
    '{"estimatedSeconds": 30, "complexity": "unknown"}',
    '{"complexity": "simple", "reason": "missing seconds"}',
  ]) {
    assert.throws(() => parseEstimateOutput(bad))
  }
})

test('normalizes model complexity aliases', () => {
  assert.equal(normalizeComplexity('simple'), 'simple')
  assert.equal(normalizeComplexity('very hard'), 'very_complex')
  assert.equal(normalizeComplexity('medium'), 'moderate')
  assert.equal(normalizeComplexity('something-else'), null)
})

test('formats durations and creates the task-facing context', () => {
  assert.equal(formatDurationZh(42), '42 秒')
  assert.equal(formatDurationZh(180), '3 分钟')
  assert.equal(formatDurationZh(197), '3 分 17 秒')
  assert.equal(formatDurationZh(3660), '1 小时 1 分钟')

  const auto = buildTaskContextText({
    estimatedSeconds: 360,
    complexity: 'complex',
    fallback: false,
  })
  assert.match(auto, /本轮处理时间预估/)
  assert.match(auto, /约需 6 分钟/)
  assert.match(auto, /复杂任务/)
  assert.match(auto, /不是硬性截止时间/)
  assert.match(auto, /简单问题直接、简洁地解决/)

  const fallback = buildTaskContextText({
    estimatedSeconds: 45,
    complexity: null,
    fallback: true,
  })
  assert.match(fallback, /模型估算暂不可用/)
  assert.match(fallback, /约 45 秒/)
  assert.doesNotMatch(fallback, /模型判断/)
  assert.equal(buildTaskContextText(null), '')

  assert.equal(fallbackEstimateSeconds(0), 30)
  assert.ok(fallbackEstimateSeconds(100) < fallbackEstimateSeconds(1000))
  assert.ok(fallbackEstimateSeconds(1_000_000) <= 7200)
})
