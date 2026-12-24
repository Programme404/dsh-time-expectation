export const ESTIMATE_LIMITS = Object.freeze({
  minSeconds: 5,
  maxSeconds: 86400,
})

export const COMPLEXITIES = Object.freeze(['simple', 'moderate', 'complex', 'very_complex'])

export const COMPLEXITY_LABELS = Object.freeze({
  simple: '轻量',
  moderate: '常规',
  complex: '复杂',
  very_complex: '大型',
})

/** Trim outer whitespace; keep the prompt's internal content unchanged. */
export function normalizePromptText(text) {
  return typeof text === 'string' ? text.trim() : ''
}

/** Count Unicode code points after trimming; input counting and history use the same rule. */
export function countPromptChars(text) {
  let count = 0
  for (const _char of normalizePromptText(text)) count += 1
  return count
}

export function normalizeComplexity(value) {
  if (typeof value !== 'string') return null
  const normalized = value.trim().toLowerCase().replace(/[\s-]+/g, '_')
  switch (normalized) {
    case 'simple':
    case 'easy':
    case 'light':
    case 'low':
      return 'simple'
    case 'moderate':
    case 'medium':
    case 'normal':
    case 'standard':
      return 'moderate'
    case 'complex':
    case 'hard':
    case 'high':
      return 'complex'
    case 'very_complex':
    case 'verycomplex':
    case 'very_hard':
    case 'expert':
      return 'very_complex'
    default:
      return null
  }
}

/**
 * Parse the estimator's strict JSON response. Accepts a surrounding Markdown
 * code fence or prose with one JSON object to tolerate ordinary model output.
 */
export function parseEstimateOutput(text) {
  let raw = typeof text === 'string' ? text.trim() : ''
  if (raw === '') throw new Error('estimate output is empty')

  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw)
  if (fenced !== null) raw = fenced[1].trim()

  let data
  try {
    data = JSON.parse(raw)
  } catch {
    const start = raw.indexOf('{')
    const end = raw.lastIndexOf('}')
    if (start < 0 || end <= start) throw new Error('estimate output is not JSON')
    data = JSON.parse(raw.slice(start, end + 1))
  }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('estimate output must be a JSON object')
  }

  let secondsValue = data.estimatedSeconds ?? data.estimated_seconds ?? data.seconds
  if (secondsValue === undefined && data.minutes !== undefined) {
    secondsValue = Number(data.minutes) * 60
  }
  const seconds = Number(secondsValue)
  if (!Number.isFinite(seconds)) throw new Error('estimatedSeconds must be a number')
  const estimatedSeconds = Math.round(seconds)
  if (estimatedSeconds < ESTIMATE_LIMITS.minSeconds || estimatedSeconds > ESTIMATE_LIMITS.maxSeconds) {
    throw new Error('estimatedSeconds is outside the allowed range')
  }

  const complexity = normalizeComplexity(data.complexity)
  if (complexity === null) throw new Error('complexity is missing or unknown')
  const reason = typeof data.reason === 'string'
    ? data.reason.replace(/\s+/g, ' ').trim().slice(0, 200)
    : ''

  return { estimatedSeconds, complexity, reason }
}

/** Only used when the auxiliary estimator call cannot return a usable result. */
export function fallbackEstimateSeconds(chars) {
  const count = Number.isFinite(chars) ? Math.max(0, chars) : 0
  return Math.min(7200, Math.max(30, Math.round(30 + count * 0.35)))
}

export function formatDurationZh(seconds) {
  const value = Math.max(0, Math.round(Number(seconds) || 0))
  if (value < 60) return `${value} 秒`
  if (value < 3600) {
    const minutes = Math.floor(value / 60)
    const remainder = value % 60
    return remainder === 0 ? `${minutes} 分钟` : `${minutes} 分 ${remainder} 秒`
  }
  const hours = Math.floor(value / 3600)
  const minutes = Math.floor((value % 3600) / 60)
  return minutes === 0 ? `${hours} 小时` : `${hours} 小时 ${minutes} 分钟`
}

/** The task-facing context for the main model, derived from the auxiliary estimate. */
export function buildTaskContextText(record) {
  if (!record || !Number.isFinite(record.estimatedSeconds) || record.estimatedSeconds <= 0) return ''
  const duration = formatDurationZh(record.estimatedSeconds)
  const lines = ['[time-expectation] 本轮处理时间预估']
  if (record.fallback === true) {
    lines.push(`- 模型估算暂不可用，暂按提示词长度粗略回退为约 ${duration}；这不是对任务复杂度的判断。`)
  } else {
    const label = record.complexity ? `（模型判断：${COMPLEXITY_LABELS[record.complexity] ?? record.complexity}任务）` : ''
    lines.push(`- 模型预估本轮执行约需 ${duration}${label}。`)
  }
  lines.push('- 这是对处理用时的预测，不是硬性截止时间。请按实际所需开展工作：简单问题直接、简洁地解决，避免不必要的步骤或过度设计；复杂任务则充分完成并验证。')
  lines.push('- 通常不必在回复中主动复述这个预估值；用户询问时可以说明。')
  return lines.join('\n')
}
