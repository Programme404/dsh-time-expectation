import { normalizePromptText, parseEstimateOutput } from './time.js'

export const ESTIMATE_TIMEOUT_MS = 12000

// Cloud-side token/cache budget for the auxiliary estimator call.
export const ESTIMATE_MAX_PROMPT_CHARS = 4000
export const ESTIMATE_MAX_CONTEXT_CHARS = 900
export const ESTIMATE_MAX_TOKENS = 512

function truncateCodepoints(text, limit) {
  const normalized = normalizePromptText(text)
  const chars = Array.from(normalized)
  return chars.length <= limit ? normalized : `${chars.slice(0, limit).join('')}…`
}

/**
 * This string is intentionally static: no timestamp, history totals, or task
 * text. A stable system prefix is the part cloud prompt caches can reuse.
 */
export function buildEstimatorSystemPrompt() {
  return [
    '你是 DeepSeek Harness 的任务用时预估器。只输出一个 JSON 对象；不要执行任务、不要调用工具、不要解释。',
    '请结合任务实际复杂度估算执行用时：考虑任务类型、范围与模块数、是否需要读写文件/运行命令/改代码/调试/测试/调研，以及步骤数和不确定性。不要只按提示词字数：长问题可能只是一次解释，短指令也可能很复杂。',
    'complexity：simple=简单问答/解释/几乎无需工具；moderate=单点小改、查询、简单调试；complex=多文件或多工具、改代码并测试、深入排查或调研；very_complex=大型实现/重构/架构或长时多阶段调试。',
    '只返回：{"estimatedSeconds":整数5-86400,"complexity":"simple|moderate|complex|very_complex","reason":"不超过40字中文理由"}',
  ].join('\n')
}

export function buildEstimatorUserMessage(promptText, recentContext = '') {
  const prompt = truncateCodepoints(promptText, ESTIMATE_MAX_PROMPT_CHARS)
  const parts = [
    '当前用户任务（只估算，不执行）：',
    '<<<',
    prompt,
    '>>>',
  ]
  const context = normalizePromptText(recentContext)
  if (context !== '') {
    parts.push('', '最近上下文（仅供理解指代，不是额外任务）：', truncateCodepoints(context, ESTIMATE_MAX_CONTEXT_CHARS))
  }
  return parts.join('\n')
}

/**
 * Ask the selected model for a tool-free complexity estimate. Returns the
 * parsed estimate plus the provider's token/cache usage when reported.
 */
export async function estimateTask({
  llm,
  modelSelection,
  sessionId,
  promptText,
  recentContext = '',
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
  let usage = null
  try {
    let reasoningEffort
    if (typeof llm.resolveModelInfo === 'function') {
      try {
        const info = await Promise.race([
          llm.resolveModelInfo(modelSelection.provider, modelSelection.model, controller.signal),
          aborted,
        ])
        const least = info?.reasoning?.efforts?.[0]
        if (least && typeof least.id === 'string') reasoningEffort = least.id
      } catch (error) {
        if (controller.signal.aborted) throw error
        /* model metadata is optional; omit the effort and continue */
      }
    }
    if (controller.signal.aborted) {
      throw controller.signal.reason ?? new Error('time-estimate aborted')
    }

    let output = ''
    let finished = false
    const request = {
      provider: modelSelection.provider,
      model: modelSelection.model,
      system: buildEstimatorSystemPrompt(),
      messages: [{
        role: 'user',
        content: [{ type: 'text', text: buildEstimatorUserMessage(promptText, recentContext) }],
      }],
      temperature: 0,
      maxTokens: ESTIMATE_MAX_TOKENS,
      sessionId,
      purpose: 'time-estimate',
      signal: controller.signal,
    }
    if (reasoningEffort !== undefined) request.reasoningEffort = reasoningEffort
    const stream = llm.stream(request)
    iterator = stream[Symbol.asyncIterator]()

    while (true) {
      const next = await Promise.race([iterator.next(), aborted])
      if (next.done) break
      const chunk = next.value
      if (!chunk || typeof chunk !== 'object') continue
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') output += chunk.text
      if (chunk.type === 'usage' && chunk.usage && typeof chunk.usage === 'object') usage = chunk.usage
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
    return { ...parseEstimateOutput(output), usage }
  } catch (error) {
    if (error && typeof error === 'object' && usage !== null) error.usage = usage
    throw error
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
