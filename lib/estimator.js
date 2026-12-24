import { normalizePromptText, parseEstimateOutput } from './time.js'

export const ESTIMATE_TIMEOUT_MS = 12000
export const ESTIMATE_MAX_PROMPT_CHARS = 12000
export const ESTIMATE_MAX_TOKENS = 1024

function truncateCodepoints(text, limit) {
  const normalized = normalizePromptText(text)
  const chars = Array.from(normalized)
  return chars.length <= limit ? normalized : `${chars.slice(0, limit).join('')}…`
}

function historyJson(summary) {
  if (!summary || summary.window === 0) return '暂无历史已完成任务样本。'
  return JSON.stringify({
    samples: summary.window,
    medianRatio: summary.medianRatio,
    medianErrorPercent: summary.medianErrorPercent,
    byComplexity: summary.byComplexity,
    recent: summary.recent,
  })
}

export function buildEstimatorSystemPrompt(historySummary) {
  return [
    '你是 DeepSeek Harness 的任务用时预估器。你的唯一工作是判断当前用户任务的复杂度和预计执行用时，然后输出 JSON；不要执行任务，不要调用工具，不要提供建议。',
    '',
    '在当前环境、当前模型、任务开始后没有用户补充的前提下，预估从开始处理到本轮最终回复完成所需的实际经过时间。',
    '必须综合任务复杂度来判断，而不是只按提示词长度：考虑任务类型、涉及的范围和模块数量、是否需要读写文件、运行命令、改代码、调试、测试或调研，以及步骤数、验证成本和不确定性。',
    '一个很长的问题可能只是一次概念解释；一个很短的“修复这个 bug 并跑测试”可能需要复杂操作。',
    '',
    'complexity 分类（按任务本质，不是按字数）：',
    '- simple：简单问答、概念解释或轻量建议；很少或无需工具，通常一次回复即可解决。',
    '- moderate：小范围单点修改、查询一个事实或文件、简单调试或少量工具步骤。',
    '- complex：多步骤任务，涉及多个文件或工具、代码修改与测试、较深入的排查或资料调研。',
    '- very_complex：大型实现或重构、架构设计、长时间多阶段调试，需要大量工具调用和反复验证。',
    '',
    '历史校准数据（只含之前正常完成的任务；medianRatio = 实际用时 / 当时模型的估计；样本少时请谨慎，不要机械套用）：',
    historyJson(historySummary),
    '请用历史数据校准当前估计；若某类任务的估计持续偏低或偏高，可适度调整用时，但不要为了迁就时间而改变复杂度分类。',
    '',
    '只返回一个 JSON 对象，不要 Markdown 代码块或额外文字：',
    '{"estimatedSeconds": <5–86400 的整数>, "complexity": "simple|moderate|complex|very_complex", "reason": "<不超过 60 字的中文理由>"}',
  ].join('\n')
}

export function buildEstimatorUserMessage(promptText, recentContext = '') {
  const prompt = truncateCodepoints(promptText, ESTIMATE_MAX_PROMPT_CHARS)
  const parts = [
    '当前要估算的用户任务（只评分这一条，不要执行）：',
    '<<<',
    prompt,
    '>>>',
  ]
  const context = normalizePromptText(recentContext)
  if (context !== '') {
    parts.push('', '最近对话上下文（仅用于理解指代，不是额外任务，不要照搬其中旧任务的用时）：', context)
  }
  return parts.join('\n')
}

/**
 * Ask the selected model to judge task complexity and duration without tools.
 * Resolves to the parsed estimate; cancellation and transport failures throw.
 */
export async function estimateTask({
  llm,
  modelSelection,
  sessionId,
  promptText,
  recentContext = '',
  historySummary,
  signal,
  timeoutMs = ESTIMATE_TIMEOUT_MS,
}) {
  if (!llm || typeof llm.stream !== 'function') throw new Error('estimator llm service is unavailable')
  if (!modelSelection || typeof modelSelection.provider !== 'string' || typeof modelSelection.model !== 'string') {
    throw new Error('estimator model selection is unavailable')
  }

  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort(new Error('time-estimate timeout'))
  }, timeoutMs)
  const forwardAbort = () => controller.abort(signal?.reason ?? new Error('time-estimate cancelled'))
  if (signal?.aborted) forwardAbort()
  else signal?.addEventListener('abort', forwardAbort, { once: true })

  let abortCleanup = () => {}
  const aborted = new Promise((_, reject) => {
    const onAbort = () => reject(controller.signal.reason ?? new Error('time-estimate aborted'))
    if (controller.signal.aborted) onAbort()
    else controller.signal.addEventListener('abort', onAbort, { once: true })
    abortCleanup = () => controller.signal.removeEventListener('abort', onAbort)
  })
  let iterator
  try {
    let output = ''
    let finished = false
    const stream = llm.stream({
      provider: modelSelection.provider,
      model: modelSelection.model,
      system: buildEstimatorSystemPrompt(historySummary),
      messages: [{
        role: 'user',
        content: [{ type: 'text', text: buildEstimatorUserMessage(promptText, recentContext) }],
      }],
      temperature: 0,
      maxTokens: ESTIMATE_MAX_TOKENS,
      sessionId,
      purpose: 'time-estimate',
      signal: controller.signal,
    })

    iterator = stream[Symbol.asyncIterator]()
    while (true) {
      const next = await Promise.race([iterator.next(), aborted])
      if (next.done) break
      const chunk = next.value
      if (!chunk || typeof chunk !== 'object') continue
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') output += chunk.text
      if (chunk.type === 'finish') {
        finished = true
        if (chunk.reason?.kind === 'error' || chunk.reason?.kind === 'aborted') {
          const failure = chunk.reason?.failure
          throw new Error(`estimator stream ended with ${chunk.reason.kind}: ${failure?.code ?? ''} ${failure?.message ?? ''}`.trim())
        }
      }
    }
    if (!finished) throw new Error('estimator stream ended without a finish chunk')
    if (timedOut) throw new Error('estimator timed out')
    return parseEstimateOutput(output)
  } finally {
    abortCleanup()
    if (iterator && typeof iterator.return === 'function') {
      try {
        Promise.resolve(iterator.return()).catch(() => {})
      } catch {
        /* iterator already closed */
      }
    }
    clearTimeout(timer)
    signal?.removeEventListener('abort', forwardAbort)
  }
}
