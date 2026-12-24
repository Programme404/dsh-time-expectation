import assert from 'node:assert/strict'
import test from 'node:test'

import {
  TIME_CONSTANTS,
  autoMinutesForChars,
  buildContextText,
  buildEstimate,
  complexityBand,
  countPromptChars,
  validManualMinutes,
} from '../lib/time.js'

test('counts trimmed prompt characters by Unicode code point', () => {
  assert.equal(countPromptChars(''), 0)
  assert.equal(countPromptChars('   \n  '), 0)
  assert.equal(countPromptChars(' 你 好\n世界 '), 6)
  assert.equal(countPromptChars('😀 a'), 3)
})

test('maps each started 200-character block to a minute with clamping', () => {
  assert.equal(TIME_CONSTANTS.charsPerMinute, 200)
  assert.equal(autoMinutesForChars(0), 1)
  assert.equal(autoMinutesForChars(1), 1)
  assert.equal(autoMinutesForChars(200), 1)
  assert.equal(autoMinutesForChars(201), 2)
  assert.equal(autoMinutesForChars(1000), 5)
  assert.equal(autoMinutesForChars(6000), 30)
  assert.equal(autoMinutesForChars(10000), 30)
})

test('derives the four rough bands from the effective minutes', () => {
  assert.equal(complexityBand(1), 'light')
  assert.equal(complexityBand(2), 'light')
  assert.equal(complexityBand(3), 'standard')
  assert.equal(complexityBand(5), 'standard')
  assert.equal(complexityBand(6), 'complex')
  assert.equal(complexityBand(15), 'complex')
  assert.equal(complexityBand(16), 'large')
})

test('manual values must be integers between 1 and 60', () => {
  assert.equal(validManualMinutes(1), 1)
  assert.equal(validManualMinutes(60), 60)
  assert.equal(validManualMinutes(0), null)
  assert.equal(validManualMinutes(61), null)
  assert.equal(validManualMinutes(2.5), null)
  assert.equal(validManualMinutes(null), null)
})

test('a manual value overrides the automatic estimate and marks its source', () => {
  const automatic = buildEstimate('x'.repeat(401))
  assert.deepEqual(
    {
      chars: automatic.chars,
      autoMinutes: automatic.autoMinutes,
      manualMinutes: automatic.manualMinutes,
      minutes: automatic.minutes,
      band: automatic.band,
    },
    { chars: 401, autoMinutes: 3, manualMinutes: null, minutes: 3, band: 'standard' },
  )

  const manual = buildEstimate('x'.repeat(401), 12)
  assert.equal(manual.autoMinutes, 3)
  assert.equal(manual.manualMinutes, 12)
  assert.equal(manual.minutes, 12)
  assert.equal(manual.band, 'complex')
  assert.match(buildContextText(manual), /用户手动调整/)
  assert.match(buildContextText(manual), /12 分钟/)
  assert.match(buildContextText(manual), /档位按用户调整后的生效用时映射/)
  assert.doesNotMatch(buildContextText(manual), /该档位只按提示词长度估算/)
  assert.doesNotMatch(buildContextText(automatic), /用户手动调整/)
  assert.match(buildContextText(automatic), /该档位只按提示词长度估算/)
  assert.equal(buildContextText(buildEstimate('   ')), '')
})
