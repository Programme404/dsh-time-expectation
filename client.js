/* dsh-time-expectation — browser half.
 *
 * Surfaces:
 *   conversation.input.right  — character count only, while composing.
 *   conversation.composer.dock — model estimate / actual duration after send.
 * Route:
 *   GET api/time-expectation/state?sessionId=...
 */
;(function () {
  const loader = typeof window !== 'undefined' ? window.__ModuleLoader__ : undefined
  if (!loader || typeof loader.load !== 'function') return

  loader.load({
    id: 'dsh-time-expectation',
    factory(require) {
      const React = require('react')
      const h = React.createElement
      const { useEffect, useState } = React

      const NS = 'dsh-time-expectation'
      const EMPTY_TURN_TIMINGS = []
      const TASK_TIME_ATTRIBUTE = 'data-time-expectation-task-time'
      const ANNOTATABLE_OUTCOMES = new Set(['completed', 'blocked', 'max-tokens', 'forked'])
      const SPEED_VALUE_PATTERN = /(\d+(?:\.\d+)?|--)(\s*(?:tok\/s|jetons\/s|ток\/с))/i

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

      async function requestJson(path) {
        const response = await fetch(path)
        let data
        try {
          data = await response.json()
        } catch {
          data = undefined
        }
        if (!response.ok) {
          const error = new Error(data?.message || data?.error || `HTTP ${response.status}`)
          error.status = response.status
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

      const CSS = `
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

      }

      return {
        inject: ['slots', 'locale'],
        apply,
      }
    },
  })
})()
