import assert from 'node:assert/strict'
import test from 'node:test'

import {
  FEATURE_NAMES,
  FEATURE_VERSION,
  extractFeatures,
  isValidFeatureVector,
  medianResidualFor,
  shrunkResidualFor,
} from '../lib/features.js'

function sample(complexity, baseSeconds, actualSeconds, at) {
  return { at, complexity, baseSeconds, actualSeconds, outcome: 'completed' }
}

const index = Object.fromEntries(FEATURE_NAMES.map((name, at) => [name, at]))

test('builds a fixed-length finite feature vector from prediction-time inputs', () => {
  const features = extractFeatures({
    promptText: '请修改 `src/app.js` 并运行测试。\n```js\nconsole.log(1)\n```\n- 第一项\n- 第二项？',
    recentContext: '用户：先看文件\n助手：已看过',
    baseSeconds: 300,
    complexity: 'complex',
    historySamples: [],
  })
  assert.equal(FEATURE_VERSION, 'v1')
  assert.equal(features.length, FEATURE_NAMES.length)
  assert.equal(isValidFeatureVector(features), true)
  assert.ok(features.every(Number.isFinite))
  assert.equal(features[index.complexityComplex], 1)
  assert.equal(features[index.complexitySimple], 0)
  assert.ok(features[index.logBaseSeconds] > 5)
  assert.ok(features[index.logFencedCodeBlocks] > 0)
  assert.ok(features[index.logListItems] > 0)
  assert.ok(features[index.logQuestionMarks] > 0)
  assert.equal(features[index.hasLinkOrPath], 1)
  assert.ok(features[index.logRecentContextChars] > 0)

  const longer = extractFeatures({
    promptText: 'x '.repeat(500),
    recentContext: '',
    baseSeconds: 300,
    complexity: 'complex',
    historySamples: [],
  })
  assert.ok(longer[index.logPromptChars] > features[index.logPromptChars])
})

test('derives calibration features only from past completed samples', () => {
  const history = [
    sample('complex', 100, 50, 1),
    sample('complex', 100, 100, 2),
    sample('simple', 100, 200, 3),
  ]
  const features = extractFeatures({
    promptText: '需要跨文件修改',
    recentContext: '',
    baseSeconds: 300,
    complexity: 'complex',
    historySamples: history,
  })
  assert.ok(Math.abs(features[index.historyMedianLogRatio] - 0) < 1e-9)
  assert.ok(Math.abs(features[index.historySameComplexityLogRatio] + Math.log(2) / 2) < 1e-9)
  assert.ok(features[index.logHistoryCount] > Math.log(3))
  assert.ok(features[index.logSameComplexityCount] > Math.log(2))
  assert.ok(Math.abs(features[index.historyRecentMeanLogRatio]) < 1e-9)
})

test('shrinks median calibration when history is small and falls back across complexity', () => {
  const two = [sample('complex', 100, 50, 1), sample('complex', 100, 50, 2)]
  const direct = medianResidualFor(two, 'complex')
  assert.ok(Math.abs(direct + Math.log(2)) < 1e-9)
  const shrunk = shrunkResidualFor(two, 'complex')
  assert.ok(Math.abs(shrunk - direct * (2 / 7)) < 1e-9)
  assert.ok(shrunk > direct)
  const other = [sample('complex', 100, 50, 1), sample('complex', 100, 50, 2), sample('simple', 100, 100, 3)]
  assert.ok(Math.abs(shrunkResidualFor(other, 'moderate') - direct * (3 / 8)) < 1e-9)
  assert.equal(shrunkResidualFor([], 'simple'), 0)
})
