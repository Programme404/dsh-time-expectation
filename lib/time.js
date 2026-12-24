export const TIME_CONSTANTS = Object.freeze({
  charsPerMinute: 200,
  minMinutes: 1,
  maxAutoMinutes: 30,
  maxManualMinutes: 60,
})

const BAND_LABELS = Object.freeze({
  light: '轻量',
  standard: '常规',
  complex: '复杂',
  large: '大型',
})

/** Trim outer whitespace without changing the prompt's internal content. */
export function normalizePromptText(text) {
  return typeof text === 'string' ? text.trim() : ''
}

/** Count Unicode code points, so emoji count as one character rather than two UTF-16 units. */
export function countPromptChars(text) {
  return Array.from(normalizePromptText(text)).length
}

/**
 * Turn prompt size into a rough expectation:
 * every started block of 200 characters adds one minute, clamped to 1–30.
 */
export function autoMinutesForChars(chars) {
  const count = Number.isFinite(chars) ? Math.max(0, Math.floor(chars)) : 0
  const estimated = Math.ceil(count / TIME_CONSTANTS.charsPerMinute)
  return Math.min(TIME_CONSTANTS.maxAutoMinutes, Math.max(TIME_CONSTANTS.minMinutes, estimated))
}

/** Validate a manual value. Returns null for an invalid or absent value. */
export function validManualMinutes(value) {
  if (!Number.isInteger(value)) return null
  if (value < TIME_CONSTANTS.minMinutes || value > TIME_CONSTANTS.maxManualMinutes) return null
  return value
}

export function complexityBand(minutes) {
  if (minutes <= 2) return 'light'
  if (minutes <= 5) return 'standard'
  if (minutes <= 15) return 'complex'
  return 'large'
}

export function buildEstimate(text, manualMinutes = null) {
  const chars = countPromptChars(text)
  const validManual = validManualMinutes(manualMinutes)
  const autoMinutes = autoMinutesForChars(chars)
  const minutes = validManual ?? autoMinutes
  const band = complexityBand(minutes)
  return {
    chars,
    autoMinutes,
    manualMinutes: validManual,
    minutes,
    band,
    bandLabel: BAND_LABELS[band],
  }
}

/**
 * The per-turn runtime context passed to the model.
 * Keep this a soft cue rather than a deadline or a claim about technical difficulty.
 */
export function buildContextText(estimate) {
  if (!estimate || estimate.chars <= 0) return ''

  const manual = estimate.manualMinutes !== null
  const source = manual
    ? `用户手动调整，优先于自动估算；自动估算为 ${estimate.autoMinutes} 分钟`
    : '自动估算'
  const bandBasis = manual
    ? '档位按用户调整后的生效用时映射，不代表真实技术难度'
    : '该档位只按提示词长度估算，不代表真实技术难度'

  return [
    '[time-expectation] 本轮时间预期（仅用于复杂度校准）',
    `- 本轮参考用时：约 ${estimate.minutes} 分钟（${source}；当前用户提示词约 ${estimate.chars} 个字符）。`,
    `- 复杂度参考：${estimate.bandLabel}。${bandBasis}。`,
    '- 这是软预期，不是硬性截止时间，也不是用户要求压缩工作；通常不必在回复中主动复述这些数值。',
    '- 请据此校准投入：简单问题直接、简洁地解决，避免不必要的计划、工具调用、额外实验或冗长展开；只有确实需要时才深入。若实际复杂度与预估不符，以正确完成所需为准，不要为赶时间牺牲正确性。',
  ].join('\n')
}
