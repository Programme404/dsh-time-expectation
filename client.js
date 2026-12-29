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

      const ZH = {
        chars: '{n} 字',
        charsTitle: '当前草稿字数',
        estimating: '正在评估任务复杂度…',
        estimated: '模型预计约 {est}',
        fallbackEstimate: '模型估算暂不可用，暂按约 {est}',
        actual: '实际 {duration}',
        ended: '任务未正常完成',
        'complexity.simple': '轻量',
        'complexity.moderate': '常规',
        'complexity.complex': '复杂',
        'complexity.very_complex': '大型',
        title: '发送后先由模型评估任务复杂度与处理用时，再执行任务；完成时记录实际用时。',
        reasonLabel: '估算依据：{reason}',
        waitingNote: '实际用时已扣除等待用户决定和网络重试的时间：{duration}',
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
        turnSpeed: '本轮 {tps} tok/s',
        turnSpeedTitle: '第 {turn} 轮输出速度：{tokens} 个输出 tokens，解码 {duration}（含推理 tokens）',
      }

      const EN = {
        chars: '{n} chars',
        charsTitle: 'Characters in the current draft',
        estimating: 'Assessing task complexity…',
        estimated: 'Model estimate: {est}',
        fallbackEstimate: 'Estimate unavailable; rough fallback: {est}',
        actual: 'actual {duration}',
        ended: 'Task did not complete',
        'complexity.simple': 'Light',
        'complexity.moderate': 'Standard',
        'complexity.complex': 'Complex',
        'complexity.very_complex': 'Large',
        title: 'After sending, the model assesses task complexity and duration before the task runs; actual time is recorded at completion.',
        reasonLabel: 'Model rationale: {reason}',
        waitingNote: 'Actual duration excludes time spent waiting for user decisions and network retries: {duration}',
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
        turnSpeed: 'This turn {tps} tok/s',
        turnSpeedTitle: 'Turn {turn} output speed: {tokens} output tokens over {duration} (includes reasoning tokens)',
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

      function tokenCountText(tokens) {
        return String(Math.max(0, Math.round(Number(tokens) || 0)))
          .replace(/\B(?=(\d{3})+(?!\d))/g, ',')
      }

      const turnSpeedBySession = new Map()
      const turnSpeedListeners = new Set()

      function sameTurnSpeed(left, right) {
        if (left === right) return true
        if (!left || !right) return false
        return left.turn === right.turn
          && left.outputTokens === right.outputTokens
          && left.decodeMs === right.decodeMs
          && left.tps === right.tps
      }

      function publishTurnSpeed(sessionId, value) {
        if (typeof sessionId !== 'string' || sessionId === '') return
        const next = value !== null && typeof value === 'object'
          && Number.isInteger(value.turn)
          && Number.isFinite(value.outputTokens)
          && Number.isFinite(value.decodeMs)
          && Number.isFinite(value.tps)
          ? value
          : null
        const previous = turnSpeedBySession.get(sessionId) ?? null
        if (sameTurnSpeed(previous, next)) return
        if (next === null) turnSpeedBySession.delete(sessionId)
        else turnSpeedBySession.set(sessionId, next)
        for (const listener of [...turnSpeedListeners]) {
          try {
            listener()
          } catch {
            /* one closed dock must not block the others */
          }
        }
      }

      function useTurnSpeed(sessionId) {
        const [snapshot, setSnapshot] = useState(() => ({
          sessionId,
          value: typeof sessionId === 'string' ? turnSpeedBySession.get(sessionId) ?? null : null,
        }))
        useEffect(() => {
          if (typeof sessionId !== 'string' || sessionId === '') {
            setSnapshot({ sessionId: null, value: null })
            return undefined
          }
          const update = () => {
            setSnapshot((previous) => {
              const value = turnSpeedBySession.get(sessionId) ?? null
              if (previous.sessionId === sessionId && sameTurnSpeed(previous.value, value)) {
                return previous
              }
              return { sessionId, value }
            })
          }
          turnSpeedListeners.add(update)
          update()
          return () => {
            turnSpeedListeners.delete(update)
          }
        }, [sessionId])
        if (snapshot.sessionId !== sessionId) {
          return typeof sessionId === 'string' ? turnSpeedBySession.get(sessionId) ?? null : null
        }
        return snapshot.value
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

      function TurnSpeedPill(props) {
        const sessionId = props.sessionId
        const speed = useTurnSpeed(sessionId)
        if (!speed || !Number.isFinite(speed.tps)) return null
        return h('span', {
          className: 'dsh-time-expectation-speed',
          'data-composer-stat': 'activity',
          title: tt('turnSpeedTitle', {
            turn: speed.turn,
            tokens: tokenCountText(speed.outputTokens),
            duration: durationText(Math.max(1, Math.round(speed.decodeMs / 1000))),
          }),
        }, h('span', { className: 'dsh-time-expectation-speed__pill' }, [
          h('svg', {
            key: 'icon',
            className: 'dsh-time-expectation-speed__icon',
            viewBox: '0 0 24 24',
            fill: 'none',
            'aria-hidden': true,
          },
          h('path', {
            d: 'M4.5 16.5a8 8 0 0 1 15 0',
            stroke: 'currentColor',
            strokeWidth: 1.8,
            strokeLinecap: 'round',
          }),
          h('path', {
            d: 'M12 14.5l3.6-4.2',
            stroke: 'currentColor',
            strokeWidth: 1.8,
            strokeLinecap: 'round',
          }),
          h('circle', { cx: 12, cy: 14.5, r: 1.4, fill: 'currentColor' })),
          h('span', {
            key: 'text',
            className: 'dsh-time-expectation-speed__text',
          }, tt('turnSpeed', { tps: tokensPerSecondText(speed.tps) })),
        ]))
      }

      function TurnEstimateDock(props) {
        const sessionId = props.sessionId
        const running = props.useSession((session) => session?.running) ?? false
        const draft = props.useInput((state) => state.draft)
        const hasDraft = typeof draft === 'string' && draft.trim() !== ''
        const [snapshot, setSnapshot] = useState(null)
        const [timingData, setTimingData] = useState({ sessionId: null, records: EMPTY_TURN_TIMINGS })
        const currentStatus = snapshot?.current?.status
        const needsCompletion = currentStatus !== undefined && currentStatus !== 'done'
        const completedTurn = snapshot?.current?.status === 'done'
          ? snapshot.current.turn
          : null
        const activeTurnTimings = timingData.sessionId === sessionId
          ? timingData.records
          : EMPTY_TURN_TIMINGS

        useEffect(() => {
          if (!sessionId) return undefined
          let cancelled = false
          let interval
          let finalTimer
          const load = async () => {
            try {
              const data = await requestJson(statePath(sessionId))
              if (!cancelled) {
                publishTurnSpeed(sessionId, data?.turnSpeed)
                setSnapshot(data)
              }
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

        if (!sessionId) return null
        // While composing the next prompt, the input row shows only its
        // character count. The last completed estimate returns once the
        // composer is empty again (or while a task is actually running).
        if (!running && hasDraft) return null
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
        const title = titleParts.join('\n')

        if (Number.isFinite(current.actualMs)) {
          const actualParts = [
            tt('actual', { duration: durationText(Math.max(1, Math.round(current.actualMs / 1000))) }),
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

        const parts = []
        if (current.fallback === true) {
          parts.push(tt('fallbackEstimate', { est: durationText(current.estimatedSeconds) }))
        } else {
          parts.push(tt('estimated', { est: durationText(current.estimatedSeconds) }))
        }

        return h(EstimateLine, {
          status: current.status === 'done' ? 'done' : 'estimated',
          text: parts.join(' · '),
          title,
        })
      }

      const CSS = `
.dsh-time-expectation-speed {
  display: inline-flex;
  min-width: 0;
  font-size: calc(var(--dsh-content-font-size-secondary, 13px) - 1px);
  line-height: calc(20px + var(--dsh-content-font-delta-secondary, 0px));
}
.dsh-time-expectation-speed__pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  box-sizing: border-box;
  max-width: 100%;
  padding: 1px 8px;
  border-radius: var(--dsw-radius-sm);
  color: var(--dsw-alias-label-tertiary, #8a94a3);
  font: inherit;
  font-variant-numeric: tabular-nums;
  line-height: inherit;
  white-space: nowrap;
}
.dsh-time-expectation-speed__icon {
  width: 14px;
  height: 14px;
  flex: none;
}
.dsh-time-expectation-speed__text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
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

        // The built-in "activity" entry reports a whole-Session average. A lower
        // priority shadows that cell with the current-turn speed only.
        ctx.effect(
          () => slots.inject('conversation.composer.dock', () => slots.register({
            name: 'conversation.composer.dock',
            id: 'activity',
            order: 0,
            priority: -1,
          }, TurnSpeedPill)),
          'time-expectation: current turn speed pill',
        )
      }

      return {
        inject: ['slots', 'locale'],
        apply,
      }
    },
  })
})()
