/* dsh-time-expectation — browser half.
 *
 * Surfaces:
 *   conversation.input.right  — character count only, while composing.
 *   conversation.composer.dock — model estimate / actual duration after send.
 *   settings.section          — estimator model picker fed by DSH's model directory.
 *   settings.section.icon     — navigation icon for that picker.
 * Routes:
 *   GET api/time-expectation/state?sessionId=...
 *   GET/POST api/time-expectation/estimator-model
 */
;(function () {
  const loader = typeof window !== 'undefined' ? window.__ModuleLoader__ : undefined
  if (!loader || typeof loader.load !== 'function') return

  loader.load({
    id: 'dsh-time-expectation',
    factory(require) {
      const React = require('react')
      const h = React.createElement
      const { useEffect, useId, useState } = React

      const NS = 'dsh-time-expectation'
      const EMPTY_TURN_TIMINGS = []
      const TASK_TIME_ATTRIBUTE = 'data-time-expectation-task-time'
      const ANNOTATABLE_OUTCOMES = new Set(['completed', 'blocked', 'max-tokens', 'forked'])
      const SPEED_VALUE_PATTERN = /(\d+(?:\.\d+)?|--)(\s*(?:tok\/s|jetons\/s|ток\/с))/i
      const ESTIMATOR_MODEL_PATH = 'api/time-expectation/estimator-model'
      const ESTIMATOR_PARTIAL_OPTION = '__dsh_time_expectation_partial__'

      const ZH = {
        chars: '{n} 字',
        charsTitle: '当前草稿字数',
        estimating: '正在评估任务复杂度…',
        estimated: '预计还需{minutes}分',
        used: '用时{minutes}分{seconds}秒',
        ended: '任务未正常完成',
        paused: '已暂停计时',
        pausedEstimate: '已暂停计时 · 预计还需{minutes}分',
        pausedNote: '暂停期间和进度汇报不计入任务用时；继续后累计暂停前的提示词和用时。',
        'complexity.simple': '轻量',
        'complexity.moderate': '常规',
        'complexity.complex': '复杂',
        'complexity.very_complex': '大型',
        title: '发送后先由模型评估任务复杂度与处理用时，再执行任务；完成时显示用时。',
        fallbackNote: '估算模型暂不可用，当前显示为按提示词长度回退的粗略值。',
        reasonLabel: '估算依据：{reason}',
        waitingNote: '任务用时已扣除等待用户决定和网络重试的时间：{duration}',
        complexityNote: '任务复杂度：{value}',
        calibrationLabel: '校准方式：{source}',
        'calibration.mlp': '本地浅层网络（{n} 个训练样本）',
        'calibration.median': '历史中位数（{n} 条记录）',
        'calibration.llm': '云端模型基准',
        usageNote: '云端估算：{calls} 次调用，输入中位 {prompt} tokens，缓存命中 {cache}，输出中位 {output} tokens',
        cacheUnknown: '未上报',
        durSeconds: '{n} 秒',
        durMinutes: '{n} 分钟',
        durMinutesSeconds: '{m} 分 {s} 秒',
        durHours: '{n} 小时',
        durHoursMinutes: '{h} 小时 {m} 分钟',
        taskDurSeconds: '{s}秒',
        taskDurMinutes: '{m}分{s}秒',
        taskDurHours: '{h}小时{m}分{s}秒',
        taskTimeSuffix: '（任务用时{duration}）',
        'settings.nav': '时间预期',
        'estimator.heading': '估算模型',
        'estimator.intro': '选择时间预期在任务开始前估算用时所用的模型。默认跟随当前任务模型；这里的设置不会改变主任务使用的模型。',
        'estimator.current': '当前设置：{value}',
        'estimator.currentValue': '{provider} · {model}',
        'estimator.followValue': '跟随当前任务模型',
        'estimator.partialValue': '仅配置了 {detail}',
        'estimator.unavailableValue': '{provider} · {model}（当前不可用）',
        'estimator.fieldLabel': '估算用的云模型',
        'estimator.followTask': '跟随当前任务模型',
        'estimator.partialOption': '当前配置不完整：{detail}',
        'estimator.unavailableOption': '当前配置（不可用）：{provider} · {model}',
        'estimator.loading': '正在读取 DSH 中已导入的模型…',
        'estimator.loadFailed': '读取模型列表失败：{message}',
        'estimator.retry': '重试',
        'estimator.empty': 'DSH 尚未提供可用模型。请先在“模型”设置中导入或配置提供商与模型。',
        'estimator.providerErrors': '以下提供商暂时无法读取模型：{providers}',
        'estimator.partialNotice': '当前只配置了部分字段（{detail}），另一项沿用任务模型。请选择下面的一组完整模型以保存，或改为跟随任务模型。',
        'estimator.unavailableNotice': '已保存的估算模型当前不在 DSH 的模型列表中（{provider} · {model}）。请选择另一个模型，或改为跟随任务模型。',
        'estimator.readOnly': '当前环境无法保存插件配置；模型列表仅供查看。可以改为在插件配置中设置 estimateProvider 和 estimateModel。',
        'estimator.save': '保存',
        'estimator.saving': '正在保存…',
        'estimator.saved': '已保存。后续估算会使用所选模型。',
        'estimator.saveFailed': '保存失败：{message}',
        'estimator.saveUnavailable': '当前环境无法保存插件配置；请直接在插件配置中设置 estimateProvider 和 estimateModel。',
        'estimator.invalidSelection': '请选择一个有效的提供商和模型，或选择跟随当前任务模型。',
        'estimator.unknownProvider': '所选提供商已不再可用，请重新选择。',
        'estimator.unknownModel': '所选模型已不再可用，请重新选择。',
        'estimator.catalogUnavailable': '暂时无法读取该提供商的模型列表，请稍后重试。',
        'estimator.helper': '保存会更新插件配置并重新加载插件；不会改变主任务使用的模型。',
        'estimator.privacy': '任务正文和最近的上下文会发送给所选估算模型所属的提供商。',
        'estimator.saveUncertain': '尚未确认保存结果（{message}）。请重新打开设置页查看当前配置。',
        'estimator.searchPlaceholder': '搜索模型或提供商',
        'estimator.noMatches': '没有匹配的模型。清除搜索内容可查看全部模型。',
        'estimator.filteredSelectionOption': '当前选择：{provider} · {model}',
        'estimator.providerDetail': '{provider}: {message}',
      }

      const EN = {
        chars: '{n} chars',
        charsTitle: 'Characters in the current draft',
        estimating: 'Assessing task complexity…',
        estimated: 'About {minutes} min left',
        used: 'Used {minutes}m {seconds}s',
        ended: 'Task did not complete',
        paused: 'Timing paused',
        pausedEstimate: 'Timing paused · about {minutes} min left',
        pausedNote: 'The pause and progress-report turn do not count toward task time; continuing keeps the earlier prompt and time.',
        'complexity.simple': 'Light',
        'complexity.moderate': 'Standard',
        'complexity.complex': 'Complex',
        'complexity.very_complex': 'Large',
        title: 'After sending, the model assesses task complexity and duration before the task runs; used time is shown on completion.',
        fallbackNote: 'The estimator was unavailable; this is a rough fallback based on prompt length.',
        reasonLabel: 'Model rationale: {reason}',
        waitingNote: 'Used time excludes time spent waiting for user decisions and network retries: {duration}',
        complexityNote: 'Task complexity: {value}',
        calibrationLabel: 'Calibration: {source}',
        'calibration.mlp': 'local shallow network ({n} training samples)',
        'calibration.median': 'historical median ({n} records)',
        'calibration.llm': 'cloud model baseline',
        usageNote: 'Cloud estimate: {calls} call(s), median prompt {prompt} tokens, cache hit {cache}, median output {output} tokens',
        cacheUnknown: 'not reported',
        durSeconds: '{n}s',
        durMinutes: '{n} min',
        durMinutesSeconds: '{m}m {s}s',
        durHours: '{n}h',
        durHoursMinutes: '{h}h {m}m',
        taskDurSeconds: '{s}s',
        taskDurMinutes: '{m}m {s}s',
        taskDurHours: '{h}h {m}m {s}s',
        taskTimeSuffix: ' (task time {duration})',
        'settings.nav': 'Time expectation',
        'estimator.heading': 'Estimator model',
        'estimator.intro': 'Choose the model Time expectation uses to estimate task duration before a task starts. By default it follows the current task model; this setting does not change the model used for the task itself.',
        'estimator.current': 'Current setting: {value}',
        'estimator.currentValue': '{provider} · {model}',
        'estimator.followValue': 'follow the current task model',
        'estimator.partialValue': 'only {detail} is configured',
        'estimator.unavailableValue': '{provider} · {model} (currently unavailable)',
        'estimator.fieldLabel': 'Cloud model for estimates',
        'estimator.followTask': 'Follow the current task model',
        'estimator.partialOption': 'Incomplete current setting: {detail}',
        'estimator.unavailableOption': 'Current setting (unavailable): {provider} · {model}',
        'estimator.loading': 'Reading models imported in DSH…',
        'estimator.loadFailed': 'Could not read the model list: {message}',
        'estimator.retry': 'Retry',
        'estimator.empty': 'DSH has no available models yet. Import or configure providers and models in Models settings first.',
        'estimator.providerErrors': 'Could not read models for these providers: {providers}',
        'estimator.partialNotice': 'Only part of the estimator is configured ({detail}); the other field follows the task model. Select a complete model below to save, or switch to following the task model.',
        'estimator.unavailableNotice': 'The saved estimator model is not in DSH\'s current model list ({provider} · {model}). Choose another model or switch to following the task model.',
        'estimator.readOnly': 'This environment cannot save plugin configuration; the model list is read-only. Set estimateProvider and estimateModel in the plugin configuration instead.',
        'estimator.save': 'Save',
        'estimator.saving': 'Saving…',
        'estimator.saved': 'Saved. Later estimates will use the selected model.',
        'estimator.saveFailed': 'Could not save: {message}',
        'estimator.saveUnavailable': 'This environment cannot save plugin configuration. Set estimateProvider and estimateModel directly in the plugin configuration.',
        'estimator.invalidSelection': 'Choose a valid provider and model, or follow the current task model.',
        'estimator.unknownProvider': 'The selected provider is no longer available. Choose another.',
        'estimator.unknownModel': 'The selected model is no longer available. Choose another.',
        'estimator.catalogUnavailable': 'Could not read this provider\'s models. Try again later.',
        'estimator.helper': 'Saving updates the plugin configuration and reloads the plugin; it does not change the model used for the task.',
        'estimator.privacy': 'The task text and recent context are sent to the provider of the selected estimator model.',
        'estimator.saveUncertain': 'The save result is not confirmed ({message}). Reopen the settings page to check the current configuration.',
        'estimator.searchPlaceholder': 'Search models or providers',
        'estimator.noMatches': 'No matching models. Clear the search to see all models.',
        'estimator.filteredSelectionOption': 'Current selection: {provider} · {model}',
        'estimator.providerDetail': '{provider}: {message}',
      }

      let translate

      function tt(key, values) {
        let text
        try {
          text = translate ? translate(key) : undefined
        } catch {
          text = undefined
        }
        if (text === undefined || text === null || text === '' || text === key) {
          const prefersZh = typeof document === 'undefined'
            || /^zh\b/i.test(document.documentElement.lang || '')
          text = prefersZh ? ZH[key] : EN[key]
        }
        if (text === undefined || text === null) text = ZH[key] ?? EN[key] ?? key
        let out = String(text)
        const names = values ? Object.keys(values) : []
        for (let index = 0; index < names.length; index += 1) {
          out = out.split(`{${names[index]}}`).join(String(values[names[index]]))
        }
        return out
      }

      function estimatorOptionValue(provider, model) {
        return JSON.stringify([provider, model])
      }

      function parseEstimatorOptionValue(value) {
        if (typeof value !== 'string' || value === '') return null
        try {
          const parsed = JSON.parse(value)
          if (Array.isArray(parsed)
            && parsed.length === 2
            && typeof parsed[0] === 'string'
            && parsed[0] !== ''
            && typeof parsed[1] === 'string'
            && parsed[1] !== '') {
            return { provider: parsed[0], model: parsed[1] }
          }
        } catch {
          /* not one of this control's provider/model option values */
        }
        return null
      }

      function estimatorOptionFor(configured) {
        const provider = typeof configured?.provider === 'string' && configured.provider !== ''
          ? configured.provider
          : null
        const model = typeof configured?.model === 'string' && configured.model !== ''
          ? configured.model
          : null
        if (provider === null && model === null) return ''
        if (provider !== null && model !== null) return estimatorOptionValue(provider, model)
        return ESTIMATOR_PARTIAL_OPTION
      }

      function estimatorConfigDetail(configured) {
        const parts = []
        if (typeof configured?.provider === 'string' && configured.provider !== '') {
          parts.push(`estimateProvider=${configured.provider}`)
        }
        if (typeof configured?.model === 'string' && configured.model !== '') {
          parts.push(`estimateModel=${configured.model}`)
        }
        return parts.join(', ')
      }

      function estimatorProvidersOf(snapshot) {
        return Array.isArray(snapshot?.providers) ? snapshot.providers : []
      }

      function findEstimatorProvider(providers, id) {
        for (const provider of providers) {
          if (provider && provider.id === id) return provider
        }
        return null
      }

      function findEstimatorModel(provider, id) {
        if (!provider || !Array.isArray(provider.models)) return null
        for (const model of provider.models) {
          if (model && model.id === id) return model
        }
        return null
      }

      function estimatorModelLabel(model) {
        const id = typeof model?.id === 'string' ? model.id : ''
        const name = typeof model?.name === 'string' && model.name !== '' ? model.name : id
        return name !== id ? `${name} (${id})` : id
      }

      function estimatorConfiguredLabel(configured, providers, t) {
        const providerId = typeof configured?.provider === 'string' && configured.provider !== ''
          ? configured.provider
          : null
        const modelId = typeof configured?.model === 'string' && configured.model !== ''
          ? configured.model
          : null
        if (providerId === null && modelId === null) return t('estimator.followValue')
        if (providerId !== null && modelId !== null) {
          const provider = findEstimatorProvider(providers, providerId)
          const providerName = provider && typeof provider.name === 'string' && provider.name !== ''
            ? provider.name
            : providerId
          const model = findEstimatorModel(provider, modelId)
          const modelName = model !== null ? estimatorModelLabel(model) : modelId
          return model !== null
            ? t('estimator.currentValue', { provider: providerName, model: modelName })
            : t('estimator.unavailableValue', { provider: providerName, model: modelName })
        }
        return t('estimator.partialValue', { detail: estimatorConfigDetail(configured) })
      }

      function estimatorErrorMessage(error, t) {
        const code = error && typeof error === 'object' ? error.code : undefined
        if (code === 'SAVE_UNAVAILABLE') return t('estimator.saveUnavailable')
        if (code === 'UNKNOWN_PROVIDER') return t('estimator.unknownProvider')
        if (code === 'UNKNOWN_MODEL') return t('estimator.unknownModel')
        if (code === 'CATALOG_UNAVAILABLE') return t('estimator.catalogUnavailable')
        if (code === 'INVALID_SELECTION' || code === 'INVALID_BODY'
          || code === 'UNSUPPORTED_MEDIA_TYPE' || code === 'BODY_TOO_LARGE') {
          return t('estimator.invalidSelection')
        }
        if (error && typeof error === 'object' && typeof error.message === 'string' && error.message !== '') {
          return error.message
        }
        return String(error ?? '')
      }

      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

      function countChars(text) {
        let count = 0
        for (const _char of typeof text === 'string' ? text.trim() : '') count += 1
        return count
      }

      function durationText(seconds) {
        const value = Math.max(0, Math.round(Number(seconds) || 0))
        if (value < 60) return tt('durSeconds', { n: value })
        if (value < 3600) {
          const minutes = Math.floor(value / 60)
          const remainder = value % 60
          return remainder === 0
            ? tt('durMinutes', { n: minutes })
            : tt('durMinutesSeconds', { m: minutes, s: remainder })
        }
        const hours = Math.floor(value / 3600)
        const minutes = Math.floor((value % 3600) / 60)
        return minutes === 0
          ? tt('durHours', { n: hours })
          : tt('durHoursMinutes', { h: hours, m: minutes })
      }

      function estimateRemainingMinutes(current) {
        const total = Number(current?.estimatedSeconds)
        if (!Number.isFinite(total) || total <= 0) return 0
        const elapsed = Number.isFinite(current?.elapsedMs) && current.elapsedMs > 0
          ? current.elapsedMs / 1000
          : 0
        const remaining = Math.max(0, total - elapsed)
        if (remaining <= 0) return 0
        return Math.max(1, Math.round(remaining / 60))
      }

      function usedTimeText(ms) {
        const totalSeconds = Math.max(1, Math.round((Number(ms) || 0) / 1000))
        return tt('used', {
          minutes: Math.floor(totalSeconds / 60),
          seconds: totalSeconds % 60,
        })
      }

      function taskDurationText(ms) {
        const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000))
        const hours = Math.floor(total / 3600)
        const minutes = Math.floor((total % 3600) / 60)
        const seconds = total % 60
        if (hours > 0) return tt('taskDurHours', { h: hours, m: minutes, s: seconds })
        if (total >= 60) return tt('taskDurMinutes', { m: minutes, s: seconds })
        return tt('taskDurSeconds', { s: seconds })
      }

      function tokensPerSecondText(tps) {
        const value = Math.max(0, Number(tps) || 0)
        return value >= 10
          ? String(Math.round(value))
          : String(Math.round(value * 10) / 10)
      }

      function replaceSpeedValue(text, value) {
        if (typeof text !== 'string') return text
        return text.replace(SPEED_VALUE_PATTERN, (_, _current, unit) => `${value}${unit}`)
      }

      function patchSpeedTextNodes(element, value) {
        for (const child of Array.from(element.childNodes ?? [])) {
          if (child.nodeType === 3) {
            const next = replaceSpeedValue(child.nodeValue, value)
            if (next !== child.nodeValue) child.nodeValue = next
          } else if (child.nodeType === 1) {
            patchSpeedTextNodes(child, value)
          }
        }
      }

      function patchSpeedLabelAttributes(element, value) {
        const label = element.getAttribute('aria-label')
        if (typeof label === 'string') {
          const next = replaceSpeedValue(label, value)
          if (next !== label) element.setAttribute('aria-label', next)
        }
        for (const child of element.querySelectorAll('[aria-label]')) {
          patchSpeedLabelAttributes(child, value)
        }
      }

      function patchTurnSpeedDisplays(sessionId, value) {
        if (typeof document === 'undefined') return
        let dialogOpen = false
        for (const root of document.querySelectorAll('[data-conversation-session]')) {
          if (root.getAttribute('data-conversation-session') !== sessionId) continue
          for (const activity of root.querySelectorAll('[data-composer-stat="activity"]')) {
            patchSpeedTextNodes(activity, value)
            patchSpeedLabelAttributes(activity, value)
            const button = activity.querySelector('button')
            if (button !== null && button.getAttribute('aria-expanded') === 'true') {
              dialogOpen = true
            }
          }
        }
        for (const tooltip of document.querySelectorAll('[role="tooltip"]')) {
          patchSpeedTextNodes(tooltip, value)
        }
        if (!dialogOpen) return
        for (const details of document.querySelectorAll('[data-session-stats-details]')) {
          for (const dd of details.querySelectorAll('dd')) patchSpeedTextNodes(dd, value)
        }
      }

      async function requestJson(path, options) {
        const response = await fetch(path, options)
        let data
        try {
          data = await response.json()
        } catch {
          data = undefined
        }
        if (!response.ok) {
          const error = new Error(data?.message || data?.error || `HTTP ${response.status}`)
          error.status = response.status
          if (typeof data?.error === 'string') error.code = data.error
          throw error
        }
        return data
      }

      function statePath(sessionId) {
        return `api/time-expectation/state?sessionId=${encodeURIComponent(sessionId)}`
      }

      function turnTimingsPath(sessionId) {
        return `api/time-expectation/turn-timings?sessionId=${encodeURIComponent(sessionId)}`
      }

      function ClockIcon() {
        return h('svg', {
          className: 'dsh-time-expectation-estimate__icon',
          viewBox: '0 0 24 24',
          fill: 'none',
          'aria-hidden': true,
        },
        h('circle', { cx: 12, cy: 12, r: 8.5, stroke: 'currentColor', strokeWidth: 1.8 }),
        h('path', {
          d: 'M12 7.5V12l3.1 1.9',
          stroke: 'currentColor',
          strokeWidth: 1.8,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }))
      }

      function SettingsClockIcon(props) {
        const size = Number.isFinite(props?.size) && props.size > 0 ? props.size : 16
        const strokeWidth = props?.active === true ? 1.9 : 1.7
        return h('svg', {
          width: size,
          height: size,
          viewBox: '0 0 24 24',
          fill: 'none',
          'aria-hidden': true,
        },
        h('circle', {
          cx: 12,
          cy: 12,
          r: 8.5,
          stroke: 'currentColor',
          strokeWidth,
        }),
        h('path', {
          d: 'M12 7.5V12l3.1 1.9',
          stroke: 'currentColor',
          strokeWidth,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }))
      }

      function CharCounter(props) {
        const draft = props.useInput((state) => state.draft)
        const chars = countChars(draft)
        if (chars === 0) return null
        return h('span', {
          className: 'dsh-time-expectation-chars',
          title: tt('charsTitle'),
          'aria-label': tt('charsTitle'),
        }, tt('chars', { n: chars }))
      }

      function EstimateLine({ status, text, title }) {
        return h('div', {
          className: 'dsh-time-expectation-estimate',
          'data-status': status,
          title,
          role: 'status',
          'aria-live': 'polite',
        }, [
          h(ClockIcon, { key: 'icon' }),
          h('span', { key: 'text', className: 'dsh-time-expectation-estimate__text' }, text),
        ])
      }

      function TurnEstimateDock(props) {
        const sessionId = props.sessionId
        const running = props.useSession((session) => session?.running) ?? false
        const draft = props.useInput((state) => state.draft)
        const hasDraft = typeof draft === 'string' && draft.trim() !== ''
        const [snapshot, setSnapshot] = useState(null)
        const [timingData, setTimingData] = useState({ sessionId: null, records: EMPTY_TURN_TIMINGS })
        const currentStatus = snapshot?.current?.status
        const needsCompletion = currentStatus !== undefined
          && currentStatus !== 'done'
          && currentStatus !== 'paused'
        const completedTurn = snapshot?.current?.status === 'done'
          ? snapshot.current.turn
          : null
        const activeTurnTimings = timingData.sessionId === sessionId
          ? timingData.records
          : EMPTY_TURN_TIMINGS
        const turnSpeed = snapshot?.turnSpeed ?? null
        const turnSpeedValue = turnSpeed !== null
          && typeof turnSpeed === 'object'
          && Number.isFinite(turnSpeed.tps)
          ? tokensPerSecondText(turnSpeed.tps)
          : '--'

        useEffect(() => {
          if (!sessionId) return undefined
          let cancelled = false
          let interval
          let finalTimer
          const load = async () => {
            try {
              const data = await requestJson(statePath(sessionId))
              if (!cancelled) setSnapshot(data)
            } catch {
              /* keep the last rendered estimate; a transient poll failure must not flicker the row */
            }
          }
          void load()
          if (running || needsCompletion) {
            interval = setInterval(load, 800)
          } else {
            // The final turn/end bookkeeping can land just after the running flag clears.
            finalTimer = setTimeout(load, 350)
          }
          return () => {
            cancelled = true
            if (interval !== undefined) clearInterval(interval)
            if (finalTimer !== undefined) clearTimeout(finalTimer)
          }
        }, [sessionId, running, needsCompletion])

        useEffect(() => {
          if (!sessionId) return undefined
          let cancelled = false
          let delayed
          const load = async () => {
            try {
              const data = await requestJson(turnTimingsPath(sessionId))
              if (cancelled) return
              setTimingData({
                sessionId,
                records: Array.isArray(data?.turnTimings) ? data.turnTimings : EMPTY_TURN_TIMINGS,
              })
            } catch {
              /* a missing annotation is preferable to a flickering completion row */
            }
          }
          void load()
          if (completedTurn !== null && completedTurn !== undefined) {
            // turn/end writes this record while the UI is settling its final node.
            delayed = setTimeout(() => { void load() }, 250)
          }
          return () => {
            cancelled = true
            if (delayed !== undefined) clearTimeout(delayed)
          }
        }, [sessionId, completedTurn])

        useEffect(() => {
          if (!sessionId || typeof document === 'undefined' || typeof MutationObserver === 'undefined') {
            return undefined
          }
          const byTurn = new Map()
          for (const record of activeTurnTimings) {
            if (record === null || typeof record !== 'object') continue
            if (!Number.isFinite(record.waitingMs) || record.waitingMs <= 0) continue
            if (!Number.isFinite(record.actualMs) || record.actualMs < 0) continue
            if (!ANNOTATABLE_OUTCOMES.has(record.outcome)) continue
            byTurn.set(String(record.turn), record)
          }

          const roots = () => {
            const matches = []
            for (const root of document.querySelectorAll('[data-conversation-session]')) {
              if (root.getAttribute('data-conversation-session') === sessionId) matches.push(root)
            }
            return matches
          }
          const scan = () => {
            for (const root of roots()) {
              for (const button of root.querySelectorAll('[data-turn-process]')) {
                let label = button.firstElementChild
                if (!label || label.tagName !== 'SPAN') {
                  label = Array.from(button.children).find((child) => child.tagName === 'SPAN') ?? null
                }
                if (!label) continue
                const record = byTurn.get(button.getAttribute('data-turn-process'))
                if (!record) {
                  if (label.hasAttribute(TASK_TIME_ATTRIBUTE)) label.removeAttribute(TASK_TIME_ATTRIBUTE)
                  continue
                }
                const suffix = tt('taskTimeSuffix', {
                  duration: taskDurationText(record.actualMs),
                })
                if (label.getAttribute(TASK_TIME_ATTRIBUTE) !== suffix) {
                  label.setAttribute(TASK_TIME_ATTRIBUTE, suffix)
                }
              }
            }
          }
          let pending
          const schedule = () => {
            if (pending !== undefined) return
            pending = setTimeout(() => {
              pending = undefined
              scan()
            }, 80)
          }
          scan()
          const observer = new MutationObserver(schedule)
          if (document.body) {
            observer.observe(document.body, {
              childList: true,
              subtree: true,
              characterData: true,
            })
          }
          return () => {
            observer.disconnect()
            if (pending !== undefined) clearTimeout(pending)
            for (const root of roots()) {
              for (const label of root.querySelectorAll(`[${TASK_TIME_ATTRIBUTE}]`)) {
                label.removeAttribute(TASK_TIME_ATTRIBUTE)
              }
            }
          }
        }, [sessionId, activeTurnTimings])

        useEffect(() => {
          if (!sessionId || typeof document === 'undefined' || typeof MutationObserver === 'undefined') {
            return undefined
          }
          const scan = () => patchTurnSpeedDisplays(sessionId, turnSpeedValue)
          let pending
          const schedule = () => {
            if (pending !== undefined) return
            pending = setTimeout(() => {
              pending = undefined
              scan()
            }, 80)
          }
          scan()
          const observer = new MutationObserver(schedule)
          if (document.body) {
            observer.observe(document.body, {
              childList: true,
              subtree: true,
              characterData: true,
            })
          }
          return () => {
            observer.disconnect()
            if (pending !== undefined) clearTimeout(pending)
          }
        }, [sessionId, turnSpeedValue])

        if (!sessionId) return null
        // While composing the next prompt, in-progress timing hides behind the
        // character count, but a completed "used time" row stays visible until
        // the next task starts or the session changes.
        if (!running && hasDraft && currentStatus !== 'done') return null
        const current = snapshot?.current
        if (!current) {
          if (!running) return null
          return h(EstimateLine, {
            status: 'estimating',
            text: tt('estimating'),
            title: tt('title'),
          })
        }

        const titleParts = [tt('title')]
        if (current.fallback === true) {
          titleParts.push(tt('fallbackNote'))
        }
        if (typeof current.reason === 'string' && current.reason !== '') {
          titleParts.push(tt('reasonLabel', { reason: current.reason }))
        }
        if (typeof current.complexity === 'string') {
          titleParts.push(tt('complexityNote', { value: tt(`complexity.${current.complexity}`) }))
        }
        const calibration = current.calibration
        if (calibration && typeof calibration === 'object') {
          if (calibration.source === 'mlp') {
            titleParts.push(tt('calibrationLabel', {
              source: tt('calibration.mlp', { n: calibration.modelSampleCount ?? 0 }),
            }))
          } else if (calibration.source === 'median-history') {
            titleParts.push(tt('calibrationLabel', {
              source: tt('calibration.median', { n: calibration.historySamples ?? 0 }),
            }))
          } else if (calibration.source === 'llm-base') {
            titleParts.push(tt('calibrationLabel', { source: tt('calibration.llm') }))
          }
        }
        const usage = snapshot?.usage
        if (usage && Number.isInteger(usage.calls) && usage.calls > 0) {
          const cache = usage.cacheReported && Number.isFinite(usage.cacheHitRate)
            ? `${Math.round(usage.cacheHitRate * 100)}%`
            : tt('cacheUnknown')
          titleParts.push(tt('usageNote', {
            calls: usage.calls,
            prompt: usage.medianPromptTokens ?? 0,
            cache,
            output: usage.medianOutputTokens ?? 0,
          }))
        }
        if (Number.isFinite(current.waitingMs) && current.waitingMs > 0) {
          titleParts.push(tt('waitingNote', {
            duration: durationText(Math.max(1, Math.round(current.waitingMs / 1000))),
          }))
        }
        if (current.status === 'paused') {
          titleParts.push(tt('pausedNote'))
          return h(EstimateLine, {
            status: 'paused',
            text: Number.isFinite(current.estimatedSeconds) && current.estimatedSeconds > 0
              ? tt('pausedEstimate', { minutes: estimateRemainingMinutes(current) })
              : tt('paused'),
            title: titleParts.join('\n'),
          })
        }

        const title = titleParts.join('\n')

        if (Number.isFinite(current.actualMs)) {
          const actualParts = [
            usedTimeText(current.actualMs),
          ]
          if (current.status === 'done' && current.outcome !== 'completed') {
            actualParts.push(tt('ended'))
          }
          return h(EstimateLine, {
            status: 'done',
            text: actualParts.join(' · '),
            title,
          })
        }

        if (current.estimatedSeconds === null) {
          return h(EstimateLine, {
            status: current.status === 'done' ? 'done' : 'estimating',
            text: current.status === 'done' ? tt('ended') : tt('estimating'),
            title,
          })
        }
        if (current.status === 'estimating') {
          return h(EstimateLine, { status: 'estimating', text: tt('estimating'), title })
        }

        return h(EstimateLine, {
          status: current.status === 'done' ? 'done' : 'estimated',
          text: tt('estimated', { minutes: estimateRemainingMinutes(current) }),
          title,
        })
      }

      function EstimatorSettings(props) {
        const t = typeof props?.t === 'function' ? props.t : tt
        const [snapshot, setSnapshot] = useState(null)
        const [status, setStatus] = useState('loading')
        const [loadError, setLoadError] = useState(null)
        const [selection, setSelection] = useState('')
        const [initialSelection, setInitialSelection] = useState('')
        const [saving, setSaving] = useState(false)
        const [notice, setNotice] = useState(null)
        const [reloadKey, setReloadKey] = useState(0)
        const [filter, setFilter] = useState('')
        const baseId = useId()

        useEffect(() => {
          let cancelled = false
          setStatus('loading')
          setLoadError(null)
          requestJson(ESTIMATOR_MODEL_PATH).then(
            (data) => {
              if (cancelled) return
              const record = data && typeof data === 'object' ? data : {}
              const next = estimatorOptionFor(record.configured)
              setSnapshot(record)
              setSelection(next)
              setInitialSelection(next)
              setStatus('ready')
            },
            (error) => {
              if (cancelled) return
              setLoadError(error)
              setStatus('error')
            },
          )
          return () => { cancelled = true }
        }, [reloadKey])

        const applySaved = (configured) => {
          const next = estimatorOptionFor(configured)
          setSnapshot((current) => (current === null ? current : { ...current, configured }))
          setSelection(next)
          setInitialSelection(next)
        }

        const verifySaved = async (wanted) => {
          for (let attempt = 0; attempt < 4; attempt += 1) {
            try {
              const data = await requestJson(ESTIMATOR_MODEL_PATH)
              const record = data && typeof data === 'object' ? data : {}
              if (estimatorOptionFor(record.configured) === wanted) return record
            } catch {
              /* the reloaded host may not accept requests for a moment */
            }
            if (attempt < 3) await sleep(200 * (attempt + 1))
          }
          return null
        }

        const handleSave = async () => {
          if (saving || status !== 'ready' || snapshot === null || snapshot.canSave !== true) return
          if (selection === initialSelection) return
          const pair = selection === '' ? null : parseEstimatorOptionValue(selection)
          if (selection !== '' && pair === null) return
          const body = pair === null
            ? { provider: null, model: null }
            : { provider: pair.provider, model: pair.model }
          setSaving(true)
          setNotice(null)
          try {
            const data = await requestJson(ESTIMATOR_MODEL_PATH, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(body),
            })
            if (!data || typeof data !== 'object' || data.ok !== true
              || !data.configured || typeof data.configured !== 'object') {
              throw Object.assign(new Error('invalid save response'), { code: 'INVALID_RESPONSE' })
            }
            if (estimatorOptionFor(data.configured) !== selection) {
              throw Object.assign(new Error('saved selection did not match'), { code: 'INVALID_RESPONSE' })
            }
            applySaved(data.configured)
            setNotice({ kind: 'success' })
          } catch (error) {
            let confirmed = null
            if (error === null || typeof error !== 'object' || typeof error.status !== 'number') {
              confirmed = await verifySaved(selection)
            }
            if (confirmed !== null) {
              applySaved(confirmed.configured)
              setNotice({ kind: 'success' })
            } else if (error !== null && typeof error === 'object' && typeof error.status === 'number') {
              setNotice({ kind: 'error', error })
            } else {
              setNotice({ kind: 'uncertain', error })
            }
          } finally {
            setSaving(false)
          }
        }

        const chooseModel = (event) => {
          setSelection(typeof event?.target?.value === 'string' ? event.target.value : '')
          setNotice(null)
        }

        const chooseFilter = (event) => {
          setFilter(typeof event?.target?.value === 'string' ? event.target.value : '')
        }

        const header = h('div', { key: 'header', className: 'dsh-time-expectation-settings__header' }, [
          h('h2', { key: 'title', className: 'dsh-time-expectation-settings__title' }, t('estimator.heading')),
          h('p', { key: 'intro', className: 'dsh-time-expectation-settings__intro' }, t('estimator.intro')),
        ])

        if (status === 'loading') {
          return h('section', { className: 'dsh-time-expectation-settings' }, [
            header,
            h('div', { key: 'card', className: 'dsh-time-expectation-settings__card' },
              h('p', {
                className: 'dsh-time-expectation-settings__note',
                role: 'status',
                'aria-live': 'polite',
              }, t('estimator.loading'))),
          ])
        }

        if (status === 'error' || snapshot === null) {
          return h('section', { className: 'dsh-time-expectation-settings' }, [
            header,
            h('div', { key: 'card', className: 'dsh-time-expectation-settings__card' }, [
              h('p', {
                key: 'error',
                className: 'dsh-time-expectation-settings__note dsh-time-expectation-settings__note--error',
                role: 'alert',
              }, t('estimator.loadFailed', { message: estimatorErrorMessage(loadError, t) })),
              h('div', { key: 'actions', className: 'dsh-time-expectation-settings__actions' },
                h('button', {
                  type: 'button',
                  className: 'dsh-time-expectation-settings__button dsh-time-expectation-settings__button--outline',
                  onClick: () => setReloadKey((value) => value + 1),
                }, t('estimator.retry'))),
            ]),
          ])
        }

        const providers = estimatorProvidersOf(snapshot)
        const canSave = snapshot.canSave === true
        const configured = snapshot.configured
        const configuredOption = estimatorOptionFor(configured)
        const configuredPair = parseEstimatorOptionValue(configuredOption)
        const configuredProvider = configuredPair === null
          ? null
          : findEstimatorProvider(providers, configuredPair.provider)
        const configuredModel = configuredPair === null
          ? null
          : findEstimatorModel(configuredProvider, configuredPair.model)
        const initialPartial = configuredOption === ESTIMATOR_PARTIAL_OPTION
        const initialUnavailable = configuredPair !== null && configuredModel === null
        const selectionPair = parseEstimatorOptionValue(selection)
        const selectionAvailable = selection === ''
          || (selectionPair !== null
            && findEstimatorModel(
              findEstimatorProvider(providers, selectionPair.provider),
              selectionPair.model,
            ) !== null)
        const groups = []
        const failedProviders = []
        let modelCount = 0
        for (const provider of providers) {
          if (!provider || typeof provider.id !== 'string' || provider.id === '') continue
          const providerName = typeof provider.name === 'string' && provider.name !== ''
            ? provider.name
            : provider.id
          if (typeof provider.error === 'string' && provider.error !== '') {
            failedProviders.push({ id: provider.id, name: providerName, message: provider.error })
          }
          const models = Array.isArray(provider.models)
            ? provider.models.filter((model) => model && typeof model.id === 'string' && model.id !== '')
            : []
          if (models.length === 0) continue
          groups.push({ id: provider.id, name: providerName, models })
          modelCount += models.length
        }
        const showSearch = modelCount > 4
        const query = showSearch ? filter.trim().toLowerCase() : ''
        const visibleGroups = []
        if (query === '') {
          visibleGroups.push(...groups)
        } else {
          for (const group of groups) {
            const providerMatches = group.name.toLowerCase().includes(query)
              || group.id.toLowerCase().includes(query)
            const models = providerMatches
              ? group.models
              : group.models.filter((model) => {
                const name = typeof model.name === 'string' ? model.name : model.id
                return name.toLowerCase().includes(query) || model.id.toLowerCase().includes(query)
              })
            if (models.length > 0) visibleGroups.push({ ...group, models })
          }
        }
        const hasVisibleModels = visibleGroups.length > 0
        const filteredEmpty = showSearch && query !== '' && !hasVisibleModels && modelCount > 0
        const selectedVisible = selectionPair !== null && visibleGroups.some((group) => (
          group.id === selectionPair.provider
          && group.models.some((model) => model.id === selectionPair.model)
        ))
        const hasSpecialSelectedOption = (initialPartial && selection === ESTIMATOR_PARTIAL_OPTION)
          || (initialUnavailable && selection === initialSelection)
        const showFilteredSelection = showSearch
          && query !== ''
          && selectionPair !== null
          && selectionAvailable
          && !selectedVisible
          && !hasSpecialSelectedOption
        const selectionProvider = selectionPair === null
          ? null
          : findEstimatorProvider(providers, selectionPair.provider)
        const selectionModel = selectionPair === null
          ? null
          : findEstimatorModel(selectionProvider, selectionPair.model)
        const dirty = selection !== initialSelection
        const canSaveNow = canSave && dirty && selectionAvailable && !saving
        const selectId = `${baseId}-estimator-model`
        const currentId = `${baseId}-estimator-current`
        const notesId = `${baseId}-estimator-notes`
        const options = [
          h('option', { key: 'follow', value: '' }, t('estimator.followTask')),
        ]
        if (initialPartial) {
          options.push(h('option', {
            key: 'current-partial',
            value: ESTIMATOR_PARTIAL_OPTION,
            disabled: true,
          }, t('estimator.partialOption', { detail: estimatorConfigDetail(configured) })))
        } else if (initialUnavailable) {
          options.push(h('option', {
            key: 'current-unavailable',
            value: initialSelection,
            disabled: true,
          }, t('estimator.unavailableOption', {
            provider: configuredPair.provider,
            model: configuredPair.model,
          })))
        }
        if (showFilteredSelection) {
          options.push(h('option', {
            key: 'filtered-selection',
            value: selection,
            disabled: true,
          }, t('estimator.filteredSelectionOption', {
            provider: selectionProvider && typeof selectionProvider.name === 'string' && selectionProvider.name !== ''
              ? selectionProvider.name
              : selectionPair.provider,
            model: selectionModel !== null ? estimatorModelLabel(selectionModel) : selectionPair.model,
          })))
        }
        for (const group of visibleGroups) {
          options.push(h('optgroup', { key: `provider:${group.id}`, label: group.name },
            group.models.map((model) => h('option', {
              key: `model:${model.id}`,
              value: estimatorOptionValue(group.id, model.id),
            }, estimatorModelLabel(model)))))
        }

        const fieldChildren = [
          h('label', {
            key: 'label',
            htmlFor: selectId,
            className: 'dsh-time-expectation-settings__label',
          }, t('estimator.fieldLabel')),
        ]
        if (showSearch) {
          fieldChildren.push(h('input', {
            key: 'search',
            type: 'search',
            className: 'dsh-time-expectation-settings__search',
            value: filter,
            placeholder: t('estimator.searchPlaceholder'),
            'aria-label': t('estimator.searchPlaceholder'),
            'aria-controls': selectId,
            autoComplete: 'off',
            spellCheck: false,
            disabled: !canSave || saving,
            onChange: chooseFilter,
          }))
        }
        fieldChildren.push(h('select', {
          key: 'select',
          id: selectId,
          className: 'dsh-time-expectation-settings__select',
          value: selection,
          'aria-describedby': `${currentId} ${notesId}`,
          'aria-busy': saving || undefined,
          onChange: chooseModel,
          disabled: !canSave || saving,
        }, options))

        const noteChildren = []
        if (selection !== '') {
          noteChildren.push(h('p', {
            key: 'privacy',
            className: 'dsh-time-expectation-settings__note',
          }, t('estimator.privacy')))
        }
        if (initialPartial) {
          noteChildren.push(h('p', {
            key: 'partial',
            className: 'dsh-time-expectation-settings__note dsh-time-expectation-settings__note--warning',
          }, t('estimator.partialNotice', { detail: estimatorConfigDetail(configured) })))
        }
        if (initialUnavailable) {
          noteChildren.push(h('p', {
            key: 'unavailable',
            className: 'dsh-time-expectation-settings__note dsh-time-expectation-settings__note--warning',
          }, t('estimator.unavailableNotice', {
            provider: configuredPair.provider,
            model: configuredPair.model,
          })))
        }
        if (failedProviders.length > 0) {
          noteChildren.push(h('p', {
            key: 'provider-errors',
            className: 'dsh-time-expectation-settings__note dsh-time-expectation-settings__note--warning',
          }, t('estimator.providerErrors', {
            providers: failedProviders.map((provider) => provider.name).join(', '),
          })))
          for (const provider of failedProviders) {
            noteChildren.push(h('p', {
              key: `provider-error:${provider.id}`,
              className: 'dsh-time-expectation-settings__note dsh-time-expectation-settings__note--warning',
            }, t('estimator.providerDetail', {
              provider: provider.name,
              message: provider.message,
            })))
          }
        }
        if (modelCount === 0 && failedProviders.length === 0) {
          noteChildren.push(h('p', {
            key: 'empty',
            className: 'dsh-time-expectation-settings__note',
          }, t('estimator.empty')))
        }
        if (filteredEmpty) {
          noteChildren.push(h('p', {
            key: 'no-matches',
            className: 'dsh-time-expectation-settings__note',
          }, t('estimator.noMatches')))
        }
        if (!canSave) {
          noteChildren.push(h('p', {
            key: 'read-only',
            className: 'dsh-time-expectation-settings__note',
          }, t('estimator.readOnly')))
        } else {
          noteChildren.push(h('p', {
            key: 'helper',
            className: 'dsh-time-expectation-settings__helper',
          }, t('estimator.helper')))
        }

        const cardChildren = []
        cardChildren.push(h('p', {
          key: 'current',
          id: currentId,
          className: 'dsh-time-expectation-settings__current',
        }, t('estimator.current', { value: estimatorConfiguredLabel(configured, providers, t) })))
        cardChildren.push(h('div', {
          key: 'field',
          className: 'dsh-time-expectation-settings__field',
        }, fieldChildren))
        cardChildren.push(h('div', {
          key: 'notes',
          id: notesId,
          className: 'dsh-time-expectation-settings__notes',
        }, noteChildren))
        cardChildren.push(h('div', { key: 'actions', className: 'dsh-time-expectation-settings__actions' },
          h('button', {
            type: 'button',
            className: 'dsh-time-expectation-settings__button dsh-time-expectation-settings__button--primary',
            disabled: !canSaveNow,
            'aria-busy': saving || undefined,
            onClick: handleSave,
          }, t(saving ? 'estimator.saving' : 'estimator.save'))))
        if (notice !== null) {
          if (notice.kind === 'success') {
            cardChildren.push(h('p', {
              key: 'notice',
              className: 'dsh-time-expectation-settings__note dsh-time-expectation-settings__note--success',
              role: 'status',
            }, t('estimator.saved')))
          } else if (notice.kind === 'uncertain') {
            cardChildren.push(h('p', {
              key: 'notice',
              className: 'dsh-time-expectation-settings__note dsh-time-expectation-settings__note--warning',
              role: 'status',
            }, t('estimator.saveUncertain', { message: estimatorErrorMessage(notice.error, t) })))
          } else {
            cardChildren.push(h('p', {
              key: 'notice',
              className: 'dsh-time-expectation-settings__note dsh-time-expectation-settings__note--error',
              role: 'alert',
            }, t('estimator.saveFailed', { message: estimatorErrorMessage(notice.error, t) })))
          }
        }

        return h('section', { className: 'dsh-time-expectation-settings' }, [
          header,
          h('div', { key: 'card', className: 'dsh-time-expectation-settings__card' }, cardChildren),
        ])
      }

      const CSS = `
.dsh-time-expectation-settings {
  display: flex;
  flex-direction: column;
  gap: 24px;
  width: 100%;
  max-width: 720px;
  min-width: 0;
  padding: 8px 0;
  color: var(--dsw-alias-label-primary);
}
.dsh-time-expectation-settings__header {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}
.dsh-time-expectation-settings__title {
  margin: 0;
  font-size: 18px;
  line-height: 28px;
  font-weight: 500;
}
.dsh-time-expectation-settings__intro {
  margin: 0;
  font-size: 14px;
  line-height: 22px;
  color: var(--dsw-alias-label-secondary);
}
.dsh-time-expectation-settings__card {
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-width: 0;
  padding: 16px;
  border: 0.5px solid var(--dsw-alias-settings-card-stroke);
  border-radius: var(--dsw-radius-xl);
  background: var(--dsw-alias-settings-card-fill);
}
.dsh-time-expectation-settings__current {
  margin: 0;
  font-size: 14px;
  line-height: 22px;
  color: var(--dsw-alias-label-secondary);
  overflow-wrap: anywhere;
}
.dsh-time-expectation-settings__field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}
.dsh-time-expectation-settings__notes {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}
.dsh-time-expectation-settings__label {
  font-size: 13px;
  line-height: 22px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
.dsh-time-expectation-settings__select {
  box-sizing: border-box;
  width: 100%;
  height: 36px;
  min-width: 0;
  padding: 0 10px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 14px;
  line-height: 22px;
  cursor: pointer;
}
@media (hover: hover) {
  .dsh-time-expectation-settings__select:hover:not(:disabled) {
    border-color: var(--dsw-alias-border-selected);
  }
}
.dsh-time-expectation-settings__select:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-brand-primary));
  outline-offset: 1px;
}
.dsh-time-expectation-settings__select:disabled {
  cursor: default;
  opacity: 0.6;
}
.dsh-time-expectation-settings__search {
  box-sizing: border-box;
  width: 100%;
  height: 36px;
  min-width: 0;
  padding: 0 10px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 14px;
  line-height: 22px;
}
.dsh-time-expectation-settings__search::placeholder {
  color: var(--dsw-alias-label-secondary);
}
@media (hover: hover) {
  .dsh-time-expectation-settings__search:hover:not(:disabled) {
    border-color: var(--dsw-alias-border-selected);
  }
}
.dsh-time-expectation-settings__search:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-brand-primary));
  outline-offset: 1px;
}
.dsh-time-expectation-settings__search:disabled {
  cursor: default;
  opacity: 0.6;
}
.dsh-time-expectation-settings__note,
.dsh-time-expectation-settings__helper {
  margin: 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
  overflow-wrap: anywhere;
}
.dsh-time-expectation-settings__note--warning {
  color: var(--dsw-alias-state-warn-primary);
}
.dsh-time-expectation-settings__note--error {
  color: var(--dsw-alias-state-error-primary);
}
.dsh-time-expectation-settings__note--success {
  color: var(--dsw-alias-state-success-primary);
}
.dsh-time-expectation-settings__actions {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}
.dsh-time-expectation-settings__button {
  box-sizing: border-box;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 36px;
  padding: 0 14px;
  border: none;
  border-radius: var(--dsw-radius-md);
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font-family: inherit;
  font-size: 14px;
  line-height: 22px;
  cursor: pointer;
}
.dsh-time-expectation-settings__button:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-brand-primary));
  outline-offset: 1px;
}
.dsh-time-expectation-settings__button:disabled {
  cursor: not-allowed;
  opacity: 0.4;
}
.dsh-time-expectation-settings__button--primary {
  background: var(--dsw-alias-button-primary-fill);
  color: var(--dsw-alias-label-primary-foreground);
}
@media (hover: hover) {
  .dsh-time-expectation-settings__button--primary:hover:not(:disabled) {
    background: var(--dsw-alias-button-primary-hover);
  }
}
.dsh-time-expectation-settings__button--outline {
  border: 0.5px solid var(--dsw-alias-border-l2);
}
@media (hover: hover) {
  .dsh-time-expectation-settings__button--outline:hover:not(:disabled) {
    background: var(--dsw-alias-interactive-bg-hover);
  }
}
.dsh-time-expectation-chars {
  color: var(--dsw-alias-label-secondary, #5f6b7a);
  font-size: 12px;
  line-height: 20px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.dsh-time-expectation-estimate {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  max-width: 100%;
  color: var(--dsw-alias-label-secondary, #5f6b7a);
  font-size: 12px;
  line-height: 20px;
  font-variant-numeric: tabular-nums;
}
.dsh-time-expectation-estimate__icon {
  width: 14px;
  height: 14px;
  flex: none;
  color: var(--dsw-alias-brand-primary, #1d5d9a);
}
.dsh-time-expectation-estimate[data-status="estimating"] .dsh-time-expectation-estimate__icon {
  animation: dsh-time-expectation-pulse 1.3s ease-in-out infinite;
}
.dsh-time-expectation-estimate__text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
[data-time-expectation-task-time]::after {
  content: attr(data-time-expectation-task-time);
  font-variant-numeric: tabular-nums;
}
@keyframes dsh-time-expectation-pulse {
  0%, 100% { opacity: 0.45; }
  50% { opacity: 1; }
}
@media (prefers-reduced-motion: reduce) {
  .dsh-time-expectation-estimate[data-status="estimating"] .dsh-time-expectation-estimate__icon {
    animation: none;
  }
}
`

      function injectStyles() {
        if (typeof document === 'undefined') return () => {}
        const previous = document.querySelector('style[data-plugin="dsh-time-expectation"]')
        if (previous !== null) previous.remove()
        const style = document.createElement('style')
        style.dataset.plugin = 'dsh-time-expectation'
        style.textContent = CSS
        document.head.appendChild(style)
        return () => {
          try {
            style.remove()
          } catch {
            /* already detached */
          }
        }
      }

      function apply(ctx) {
        const slots = ctx?.slots
        if (!slots || typeof slots.inject !== 'function' || typeof slots.register !== 'function') return

        ctx.effect(() => {
          let off
          try {
            if (ctx.locale && typeof ctx.locale.register === 'function') {
              off = ctx.locale.register(NS, { zh: ZH, en: EN })
            }
            if (ctx.locale && typeof ctx.locale.bind === 'function') {
              const bound = ctx.locale.bind(NS)
              if (typeof bound === 'function') translate = bound
            }
          } catch {
            translate = undefined
          }
          return () => {
            translate = undefined
            try {
              if (typeof off === 'function') off()
            } catch {
              /* ignore late locale cleanup */
            }
          }
        }, 'time-expectation: locale')

        ctx.effect(() => injectStyles(), 'time-expectation: styles')

        ctx.effect(
          () => slots.inject('conversation.input.right', () => slots.register({
            name: 'conversation.input.right',
            id: 'time-expectation-chars',
            order: 10,
          }, CharCounter)),
          'time-expectation: character counter',
        )

        ctx.effect(
          () => slots.inject('conversation.composer.dock', () => slots.register({
            name: 'conversation.composer.dock',
            id: 'time-expectation-estimate',
            order: 5,
          }, TurnEstimateDock)),
          'time-expectation: estimate display',
        )

        ctx.effect(
          () => slots.inject('settings.section', () => slots.register({
            name: 'settings.section',
            id: 'time-expectation',
            order: 15,
            label: () => tt('settings.nav'),
            locale: NS,
          }, EstimatorSettings)),
          'time-expectation: estimator settings',
        )

        ctx.effect(
          () => slots.inject('settings.section.icon', () => slots.register({
            name: 'settings.section.icon',
            id: 'time-expectation',
          }, SettingsClockIcon)),
          'time-expectation: estimator settings icon',
        )

      }

      return {
        inject: ['slots', 'locale'],
        apply,
      }
    },
  })
})()
